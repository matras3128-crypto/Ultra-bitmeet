import { RoomServiceClient, TokenVerifier, TrackSource, DataPacket_Kind } from 'livekit-server-sdk';

const KEY = process.env.LK_API_KEY;
const SECRET = process.env.LK_API_SECRET;
const WS_URL = process.env.LK_URL || 'wss://project-l-yjn0c5i0.livekit.cloud';
const HTTP_URL = WS_URL.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
const svc = new RoomServiceClient(HTTP_URL, KEY, SECRET);
const verifier = new TokenVerifier(KEY, SECRET);

const notify = (room, msg) =>
  svc.sendData(room, new TextEncoder().encode(JSON.stringify(msg)), DataPacket_Kind.RELIABLE).catch(() => {});

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!KEY || !SECRET) return res.status(500).json({ error: 'Missing LK_API_KEY / LK_API_SECRET' });

  const jwt = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  let claims;
  try { claims = await verifier.verify(jwt); } catch { return res.status(401).json({ error: 'bad token' }); }

  const { room, action, target, role } = req.body || {};
  if (!claims.video?.roomJoin || claims.video.room !== room) return res.status(403).json({ error: 'wrong room' });
  const me = claims.sub;

  const [info] = await svc.listRooms([room]);
  if (!info) return res.status(404).json({ error: 'no room' });
  let meta = {}; try { meta = JSON.parse(info.metadata || '{}'); } catch {}

  const isHost = meta.host === me;
  const cohosts = meta.cohosts || [];
  if (!isHost && !cohosts.includes(me)) return res.status(403).json({ error: 'forbidden' });
  if (action !== 'end' && !target) return res.status(400).json({ error: 'missing target' });
  if (target && target === meta.host) return res.status(403).json({ error: 'host untouchable' });
  if (!isHost && target && cohosts.includes(target)) return res.status(403).json({ error: 'cohost protected' });

  const sourcesFor = (r) => (r === 'member' ? [TrackSource.CAMERA, TrackSource.MICROPHONE] : undefined);

  try {
    switch (action) {
      case 'kick':
        await svc.removeParticipant(room, target);
        break;

      case 'mute': {
        const p = (await svc.listParticipants(room)).find((x) => x.identity === target);
        const mic = p?.tracks?.find((t) => t.source === TrackSource.MICROPHONE);
        if (mic) await svc.mutePublishedTrack(room, target, mic.sid, true);
        await svc.updateParticipant(room, target, undefined, {
          canSubscribe: true, canPublish: false, canPublishData: true
        });
        await notify(room, { t: 'force', to: target });
        break;
      }

      case 'unmute': {
        const r = cohosts.includes(target) ? 'cohost' : 'member';
        await svc.updateParticipant(room, target, undefined, {
          canSubscribe: true, canPublish: true, canPublishData: true, canPublishSources: sourcesFor(r)
        });
        await notify(room, { t: 'unforce', to: target });
        break;
      }

      case 'role': {
        if (!isHost) return res.status(403).json({ error: 'host only' });
        if (!['cohost', 'member'].includes(role)) return res.status(400).json({ error: 'bad role' });
        const next = role === 'cohost'
          ? [...new Set([...cohosts, target])]
          : cohosts.filter((x) => x !== target);
        await svc.updateRoomMetadata(room, JSON.stringify({ ...meta, cohosts: next }));
        await svc.updateParticipant(room, target, undefined, {
          canPublish: true, canPublishSources: sourcesFor(role)
        });
        await notify(room, { t: 'roleUpdate', pid: target, role });
        break;
      }

      case 'end':
        if (!isHost) return res.status(403).json({ error: 'host only' });
        await svc.deleteRoom(room);
        break;

      default:
        return res.status(400).json({ error: 'unknown action' });
    }
    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: e?.message || String(e) });
  }
}
