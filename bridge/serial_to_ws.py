#!/usr/bin/env python3
"""
USB-Serial -> WebSocket Bridge for ESP32 / Arduino IMU Spray Controllers.

Reads newline-delimited JSON or CSV packets from a Serial port (e.g. COM3 or /dev/ttyUSB0)
and streams them over WebSocket to VELT.

Supported serial line formats:
  1) JSON (recommended):
     {"yaw": 12.4, "pitch": -3.8, "roll": 0.5, "spray": true, "intensity": 0.85}
     {"dx": 0.4, "dy": -0.2, "button": 1, "intensity": 0.9}
     {"x": 0.5, "y": 0.3, "active": true, "intensity": 0.8}
     {"qw": 1.0, "qx": 0.0, "qy": 0.0, "qz": 0.0, "spray": true}

  2) Compact CSV (5 values -> yaw,pitch,roll,button,intensity):
     12.4,-3.8,0.5,1,0.85

Usage:
  # Direct WebSocket server mode (browser connects directly to ws://localhost:8765):
  python bridge/serial_to_ws.py --port COM3 --baud 115200

  # Hub client mode (sends packets into `npm run bridge`):
  python bridge/serial_to_ws.py --port COM3 --baud 115200 --hub ws://localhost:8765
"""

import argparse
import asyncio
import json
import math
import sys
import threading
from typing import Optional, Set

try:
    import serial  # type: ignore
    import websockets  # type: ignore
except ImportError as exc:
    print(f"Missing dependency: {exc}")
    print("Install with: pip install -r bridge/requirements.txt")
    sys.exit(1)


def parse_serial_line(line: str) -> Optional[str]:
    text = line.strip()
    if not text:
        return None

    # JSON packet pass-through with strict validation (reject NaN/Infinity)
    if text.startswith("{"):
        try:
            obj = json.loads(text)
            if isinstance(obj, dict):
                return json.dumps(obj, allow_nan=False)
        except (json.JSONDecodeError, ValueError):
            return None

    # Compact CSV fallback: yaw,pitch,roll,button[,intensity]
    parts = [p.strip() for p in text.split(",")]
    if len(parts) in (4, 5):
        try:
            yaw = float(parts[0])
            pitch = float(parts[1])
            roll = float(parts[2])
            btn_raw = float(parts[3])
            intensity = float(parts[4]) if len(parts) == 5 else 0.85
            if not all(math.isfinite(v) for v in (yaw, pitch, roll, btn_raw, intensity)):
                return None
            button = int(btn_raw) > 0
            return json.dumps(
                {
                    "yaw": yaw,
                    "pitch": pitch,
                    "roll": roll,
                    "spray": button,
                    "intensity": max(0.0, min(1.0, intensity)),
                },
                allow_nan=False,
            )
        except ValueError:
            return None

    return None


def _enqueue_latest(queue: asyncio.Queue, payload: str) -> None:
    if queue.full():
        try:
            queue.get_nowait()
        except asyncio.QueueEmpty:
            pass
    try:
        queue.put_nowait(payload)
    except asyncio.QueueFull:
        pass


def serial_reader_thread(
    port: str,
    baud: int,
    loop: asyncio.AbstractEventLoop,
    queue: asyncio.Queue,
    stop_event: threading.Event,
) -> None:
    try:
        ser = serial.Serial(port, baud, timeout=0.1)
        print(f"[Serial] Connected to {port} @ {baud} baud")
    except Exception as exc:
        print(f"[Serial] Failed to open {port}: {exc}")
        stop_event.set()
        return

    with ser:
        while not stop_event.is_set():
            try:
                raw = ser.readline()
                if not raw:
                    continue
                line = raw.decode("utf-8", errors="ignore")
                payload = parse_serial_line(line)
                if payload and not loop.is_closed():
                    loop.call_soon_threadsafe(_enqueue_latest, queue, payload)
            except Exception as exc:
                print(f"[Serial] Read error (device disconnected?): {exc}")
                stop_event.set()
                break


async def run_ws_server(host: str, ws_port: int, queue: asyncio.Queue, stop_event: threading.Event) -> None:
    clients: Set = set()

    async def handler(websocket):
        clients.add(websocket)
        print(f"[WS Server] Browser connected ({len(clients)} total)")
        try:
            async for _ in websocket:
                pass
        finally:
            clients.discard(websocket)
            print(f"[WS Server] Browser disconnected ({len(clients)} total)")

    async with websockets.serve(handler, host, ws_port):
        print(f"[WS Server] Listening on ws://{host}:{ws_port}")
        while not stop_event.is_set():
            try:
                payload = await asyncio.wait_for(queue.get(), timeout=0.25)
            except asyncio.TimeoutError:
                continue

            if clients:
                await asyncio.gather(
                    *(client.send(payload) for client in list(clients)),
                    return_exceptions=True,
                )


async def run_hub_client(hub_url: str, queue: asyncio.Queue, stop_event: threading.Event) -> None:
    while not stop_event.is_set():
        try:
            print(f"[WS Client] Connecting to hub {hub_url}...")
            async with websockets.connect(hub_url) as ws:
                print(f"[WS Client] Connected to {hub_url}")
                while not stop_event.is_set():
                    try:
                        payload = await asyncio.wait_for(queue.get(), timeout=0.25)
                    except asyncio.TimeoutError:
                        continue
                    await ws.send(payload)
        except Exception as exc:
            print(f"[WS Client] Disconnected ({exc}). Retrying in 2s...")
            await asyncio.sleep(2.0)


async def main() -> None:
    parser = argparse.ArgumentParser(description="USB-Serial to WebSocket bridge for VELT")
    parser.add_argument("--port", required=True, help="Serial port (e.g. COM3 or /dev/ttyUSB0)")
    parser.add_argument("--baud", type=int, default=115200, help="Baud rate (default: 115200)")
    parser.add_argument("--host", default="0.0.0.0", help="WS server bind host (default: 0.0.0.0)")
    parser.add_argument("--ws-port", type=int, default=8765, help="WS server port (default: 8765)")
    parser.add_argument("--hub", default=None, help="Optional WS Hub URL (e.g. ws://localhost:8765) instead of hosting server")
    args = parser.parse_args()

    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=256)
    stop_event = threading.Event()

    reader = threading.Thread(
        target=serial_reader_thread,
        args=(args.port, args.baud, loop, queue, stop_event),
        daemon=True,
    )
    reader.start()

    try:
        if args.hub:
            await run_hub_client(args.hub, queue, stop_event)
        else:
            await run_ws_server(args.host, args.ws_port, queue, stop_event)
    finally:
        stop_event.set()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n[Bridge] Stopped.")
