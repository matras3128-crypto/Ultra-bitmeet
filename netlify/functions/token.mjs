import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk';

const KEY = process.env.LK_API_KEY;
const SECRET = process.env.LK_API_SECRET;
const WS_URL = process.env.LK_URL || 'wss://project-l-yjn0c5i0.livekit.cloud';
const HTTP_URL = WS_URL.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');

const svc = new RoomServiceClient(HTTP_URL, KEY, SECRET);

const res = (statusCode, body) => ({
  statusCode,
  headers: {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  },
  body: JSON.stringify(body)
});

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') return res(405, { error: 'POST only' });
  if (!KEY || !SECRET) return res(500, { error: 'Missing LK_API_KEY / LK_API_SECRET' });

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return res(400, { error: 'Bad JSON' });
  }

  const { room, identity, name } = body;

  if (!room || !/^bitmeet-[a-z0-9-]{4,24}$/.test(room)) {
    return res(400, { error: 'bad room' });
  }
  if (!identity || !/^u-[a-z0-9]{4,12}$/.test(identity)) {
    return res(400, { error: 'bad identity' });
  }

  try {
    await svc.createRoom({
      name: room,
      emptyTimeout: 600,
      metadata: JSON.stringify({ host: identity, cohosts: [] })
    });

    const [info] = await svc.listRooms([room]);
    let meta = {};
    try {
      meta = JSON.parse(info?.metadata || '{}');
    } catch {}

    let role = 'member';

    if (meta.host === identity) {
      role = 'host';
    } else if ((meta.cohosts || []).includes(identity)) {
      role = 'cohost';
    } else if ((await svc.listParticipants(room)).length === 0) {
      await svc.updateRoomMetadata(room, JSON.stringify({ host: identity, cohosts: [] }));
      role = 'host';
    }

    const at = new AccessToken(KEY, SECRET, {
      identity,
      name: String(name || 'Гость').slice(0, 24),
      ttl: '8h'
    });

    at.addGrant({
      roomJoin: true,
      room,
      canSubscribe: true,
      canPublish: true,
      canPublishData: true,
      canPublishSources:
        role === 'member'
          ? [TrackSource.CAMERA, TrackSource.MICROPHONE]
          : undefined
    });

    return res(200, {
      token: await at.toJwt(),
      url: WS_URL,
      role
    });
  } catch (e) {
    return res(500, { error: e?.message || String(e) });
  }
};
