import { RoomServiceClient, TokenVerifier, TrackSource, DataPacket_Kind } from 'livekit-server-sdk';

const KEY = process.env.LK_API_KEY;
const SECRET = process.env.LK_API_SECRET;
const WS_URL = process.env.LK_URL || 'wss://project-l-yjn0c5i0.livekit.cloud';
const HTTP_URL = WS_URL.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
const svc = new RoomServiceClient(HTTP_URL, KEY, SECRET);
const verifier = new TokenVerifier(KEY, SECRET);

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });

const notify = (room, msg) =>
  svc.sendData(room, new TextEncoder().encode(JSON.stringify(msg)), DataPacket_Kind.RELIABLE).catch(() => {});

export default async (request) => {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (!KEY || !SECRET) return json({ error: 'Missing LK_API_KEY / LK_API_SECRET' }, 500);

  const jwt = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  let claims;
  try { claims = await verifier.verify(jwt); } catch { return json({ error: 'bad token' }, 401); }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
  const { room, action, target, role } = body || {};

  if (!claims.video?.roomJoin || claims.video.room !== room) return json({ error: 'wrong room' }, 403);
  const me = claims.sub;

  const [info] = await svc.listRooms([room]);
  if (!info) return json({ error: 'no room' }, 404);
  let meta = {}; try { meta = JSON.parse(info.metadata || '{}'); } catch {}

  const isHost = meta.host === me;
  const cohosts = meta.cohosts || [];
  if (!isHost && !cohosts.includes(me)) return json({ error: 'forbidden' }, 403);
  if (action !== 'end' && !target) return json({ error: 'missing target' }, 400);
  if (target && target === meta.host) return json({ error: 'host untouchable' }, 403);
  if (!isHost && target && cohosts.includes(target)) return json({ error: 'cohost protected' }, 403);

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
        if (!isHost) return json({ error: 'host only' }, 403);
        if (!['cohost', 'member'].includes(role)) return json({ error: 'bad role' }, 400);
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
        if (!isHost) return json({ error: 'host only' }, 403);
        await svc.deleteRoom(room);
        break;

      default:
        return json({ error: 'unknown action' }, 400);
    }
    return json({ ok: true });
  } catch (e) {
    return json({ error: e?.message || String(e) }, 500);
  }
};

export const config = {
  path: '/api/moderate',
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] }
};
