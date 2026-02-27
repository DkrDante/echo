import uvicorn
import socketio
import websockets
import logging
import requests
import time
import asyncio
import json
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from gesture_classifier import GestureClassifier

# ---- Configuration & Logging ----
logging.basicConfig(level=logging.INFO, format="%(asctime)s | %(levelname)s | %(message)s")
log = logging.getLogger("EchoSafe-Server")

# This is the specific route we are targeting
RENDER_BASE_URL = "https://exchosafebe.onrender.com"
CAB_SNAPSHOT_URL = f"{RENDER_BASE_URL}/upload/cab-snapshot"

# ---- FastAPI Setup ----
app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ---- Socket.IO Setup ----
sio = socketio.AsyncServer(async_mode="asgi", cors_allowed_origins="*")
socket_app = socketio.ASGIApp(sio, other_asgi_app=app)

# ---- Globals & State ----
_classifier = GestureClassifier()
_browser_sids: set[str] = set()
_live_gps: dict[str, dict] = {}  # Stores {ride_id: {lat, lng}} for live tracking
AUTH_TOKEN = None

def fetch_fresh_token():
    try:
        log.info("Fetching fresh Auth Token from Render...")
        payload = {"userId": "cab-device-abc", "role": "CAB_DEVICE"}
        resp = requests.post(f"{RENDER_BASE_URL}/auth/token", json=payload, timeout=10)
        if resp.status_code == 201:
            token = resp.json().get("token")
            log.info("✅ Auth Token secured.")
            return token
    except Exception as e:
        log.error(f"❌ Failed to fetch auth token: {e}")
    return None

async def notify_render_backend(image_url: str, ride_id: str, lat: float, lng: float):
    """Opens a raw WebSocket to Render, fires SOS, then streams live location every 5s."""
    global AUTH_TOKEN
    ws_url = RENDER_BASE_URL.replace("https://", "wss://").replace("http://", "ws://")

    if not AUTH_TOKEN:
        AUTH_TOKEN = fetch_fresh_token()

    # Seed the initial GPS position
    _live_gps[ride_id] = {"lat": lat, "lng": lng}

    try:
        log.info("Opening WebSocket to Render backend at %s...", ws_url)
        async with websockets.connect(ws_url) as ws:

            # STEP 1: REGISTER — must be the very first message
            await ws.send(json.dumps({
                "type": "REGISTER",
                "payload": {"token": AUTH_TOKEN, "role": "CAB_DEVICE", "rideId": ride_id}
            }))
            log.info("REGISTER sent. Waiting for confirmation...")

            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=5.0)
                resp = json.loads(raw)
                if resp.get("type") == "REGISTERED":
                    log.info("✅ REGISTERED. Role: %s", resp.get("payload", {}).get("role"))
                else:
                    log.warning("⚠️ Unexpected response: %s", raw)
            except asyncio.TimeoutError:
                log.error("❌ REGISTER timed out.")
                return

            # STEP 2: SOS_RAISED
            await ws.send(json.dumps({
                "type": "SOS_RAISED",
                "payload": {"imageUrl": image_url}
            }))
            log.info("🚨 SOS_RAISED sent. imageUrl: %s", image_url)

            # STEP 3: Stream LOCATION_UPDATE every 5s for up to 2 minutes
            for tick in range(24):
                coords = _live_gps.get(ride_id, {"lat": lat, "lng": lng})
                await ws.send(json.dumps({
                    "type": "LOCATION_UPDATE",
                    "payload": {"lat": coords["lat"], "lng": coords["lng"]}
                }))
                log.info("📍 [%d/24] LOCATION_UPDATE: lat=%.5f lng=%.5f", tick + 1, coords["lat"], coords["lng"])
                await asyncio.sleep(5)

            # STEP 4: Close gracefully
            await ws.close(code=1000, reason="SOS dispatched")
            log.info("🔒 WebSocket closed cleanly (code 1000).")

    except Exception as e:
        log.error("❌ Render WebSocket error: %s", e)
    finally:
        _live_gps.pop(ride_id, None)  # Cleanup


# ---- Socket.IO Event Handlers ----

@sio.event
async def connect(sid, environ):
    _browser_sids.add(sid)
    log.info("Browser connected: %s (Total: %d)", sid, len(_browser_sids))

@sio.event
async def disconnect(sid):
    _browser_sids.discard(sid)
    log.info("Browser disconnected: %s", sid)

@sio.event
async def location_update(sid, data):
    """Frontend pushes fresh GPS coordinates continuously via watchPosition."""
    ride_id = data.get("rideId", "ride123")
    lat = float(data.get("lat", 0))
    lng = float(data.get("lng", 0))
    if ride_id in _live_gps:  # Only update if an active SOS is in progress
        _live_gps[ride_id] = {"lat": lat, "lng": lng}
        log.info("📡 GPS refreshed for ride %s: lat=%.5f lng=%.5f", ride_id, lat, lng)

@sio.event
async def video_frame(sid, data):
    """Processes camera frames for gesture verification."""
    try:
        result = _classifier.process_base64_frame(data)
        if result.get("stable") and result.get("letter") in ["1", "L"]:
            log.info("✅ Gesture '%s' confirmed for SID: %s. Emitting back to frontend.", result["letter"], sid)
            
            # Send the exact verified frame to the frontend
            await sio.emit("gesture_detected", {
                "letter": result["letter"], 
                "image": data
            }, room=sid)
    except Exception as e:
        log.error("Gesture analysis error: %s", e)

@sio.event
async def final_dispatch_data(sid, data):
    """Relays driver details + the verified evidence frame to Render cloud."""
    global AUTH_TOKEN
    frame = data.get("image")
    if not frame:
        log.error("Dispatch failed: No evidence image found in websocket payload for %s", sid)
        return

    log.info("🚀 Relaying cab snapshot report to Render for %s...", data.get("driverName"))

    try:
        # Convert base64 data URI to raw binary
        if "," in frame:
            frame = frame.split(",")[1]
        
        import base64
        import io
        img_binary = base64.b64decode(frame)

        # Multipart form data as per OpenAPI specs
        files = {'image': ('snapshot.png', io.BytesIO(img_binary), 'image/png')}
        form_data = {'rideId': data.get("rideId", "ride123")}

        if not AUTH_TOKEN: 
            AUTH_TOKEN = fetch_fresh_token()
            
        headers = {}
        if AUTH_TOKEN:
            headers['Authorization'] = f'Bearer {AUTH_TOKEN}'

        response = requests.post(CAB_SNAPSHOT_URL, data=form_data, files=files, headers=headers, timeout=15)
        log.info("Cloud Upload Response [%d]: %s", response.status_code, response.text)
        
        if response.status_code == 201:
            resp_json = {}
            try:
                resp_json = response.json()
            except Exception:
                pass

            # Try multiple possible key names the API might use
            image_url = str(
                resp_json.get("imageUrl")
                or resp_json.get("url")
                or resp_json.get("fileUrl")
                or resp_json.get("snapshot_url")
                or resp_json.get("data", {}).get("url")
                or ""
            )
            log.info("✅ Upload Successful. imageUrl resolved to: '%s'", image_url)

            # Fire the SOS_RAISED websocket event to the Render backend
            lat = float(data.get("lat", 0))
            lng = float(data.get("lng", 0))
            asyncio.create_task(notify_render_backend(image_url, data.get("rideId", "ride123"), lat, lng))

            await sio.emit("dispatch_confirmed", {"status": "synced", "imageUrl": image_url}, room=sid)
        else:
            log.error("Render error: %s", response.text)
    except Exception as e:
        log.error("Critical Cloud Sync Error: %s", e)

# ---- HTTP Endpoints (For terminal listener.py) ----

@app.post("/trigger-distress")
async def trigger_distress(payload: dict):
    keyword = payload.get("keyword", "distress")
    confidence = payload.get("confidence", 1.0)
    log.info("🚨 Distress trigger received (kw: %s, conf: %.2f)", keyword, confidence)
    
    for sid in list(_browser_sids):
        await sio.emit(
            "distress_detected",
            {"keyword": keyword, "confidence": confidence},
            room=sid,
        )
    return JSONResponse({"ok": True, "broadcast_to": len(_browser_sids)})

@app.get("/health")
async def health():
    return {"status": "ok", "browsers": len(_browser_sids)}

if __name__ == "__main__":
    AUTH_TOKEN = fetch_fresh_token()
    uvicorn.run(socket_app, host="0.0.0.0", port=8000)