import os
import time
import hmac
import base64
import hashlib
import asyncio
from typing import Dict, List

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

ALLOW_ORIGINS = os.getenv("SITE_ORIGIN", "https://bitmeetorg.netlify.app").split(",")
ALLOW_ORIGINS = [o.strip() for o in ALLOW_ORIGINS if o.strip()]
TURN_SECRET = os.getenv("TURN_SECRET", "")
TURN_URLS = [u.strip() for u in os.getenv("TURN_URLS", "").split(",") if u.strip()]

REPORT_TTL = 20
ACTION_COOLDOWN = 15

app = FastAPI(title="Syntetix Assist")
app.add_middleware(CORSMiddleware, allow_origins=ALLOW_ORIGINS, allow_methods=["*"], allow_headers=["*"])


class Report(BaseModel):
    room: str
    identity: str
    participants: int = 1
    canPlaybackAudio: bool = True
    micEnabled: bool = True
    micPublished: bool = True
    micMuted: bool = False
    forceMuted: bool = False
    remoteAudioTracks: int = 0
    remoteMicCount: int = 0
    connectionState: str = "connected"
    quality: str = "good"
    audioOnly: bool = False


store: Dict[str, dict] = {}
last_action: Dict[str, float] = {}
lock = asyncio.Lock()


@app.get("/health")
async def health():
    return {"ok": True, "service": "syntetix-assist"}


@app.post("/report")
async def report(r: Report, request: Request):
    now = time.time()
    key = f"{r.room}:{r.identity}"
    async with lock:
        store[key] = {"r": r.model_dump(), "ts": now, "ip": request.client.host if request.client else ""}
        for k in list(store):
            if now - store[k]["ts"] > REPORT_TTL:
                del store[k]
        actions: List[str] = []

        def add(action: str):
            lk = f"{key}:{action}"
            if now - last_action.get(lk, 0) > ACTION_COOLDOWN:
                last_action[lk] = now
                actions.append(action)

        if r.connectionState in ("failed", "disconnected"):
            add("reconnect")
        else:
            if r.participants > 1 and not r.canPlaybackAudio:
                add("start_audio")
            if r.micEnabled and not r.micPublished and not r.forceMuted:
                add("republish_mic")
            if r.participants > 1 and r.remoteMicCount > 0 and r.remoteAudioTracks == 0:
                add("reconnect")
            if r.participants >= 4 and r.quality == "poor" and not r.audioOnly:
                add("audio_only")
            if r.audioOnly and r.quality == "good":
                add("restore_video")

        room_reports = [v["r"] for v in store.values() if v["r"]["room"] == r.room and now - v["ts"] < REPORT_TTL]
        silent = sum(1 for x in room_reports if not x["canPlaybackAudio"])
        poor = sum(1 for x in room_reports if x["quality"] == "poor")

    return {"actions": actions, "room": {"participants": len(room_reports), "silent": silent, "poor": poor}}


@app.get("/turn")
async def turn(identity: str = "guest", ttl: int = 3600):
    if not TURN_SECRET or not TURN_URLS:
        return {"enabled": False, "uris": []}
    ttl = max(60, min(ttl, 86400))
    username = f"{int(time.time()) + ttl}:{identity}"
    digest = hmac.new(TURN_SECRET.encode(), username.encode(), hashlib.sha1).digest()
    credential = base64.b64encode(digest).decode()
    return {"enabled": True, "username": username, "credential": credential, "ttl": ttl, "uris": TURN_URLS}
