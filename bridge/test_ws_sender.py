#!/usr/bin/env python3
"""
Test WebSocket coordinate & IMU telemetry sender for VELT.

Modes:
  1) coords (default): sends normalized coordinates {"x": 0..1, "y": 0..1, "active": true, "intensity": 0..1}
  2) imu:              sends ESP32-like Euler IMU angles {"yaw", "pitch", "roll", "spray", "intensity"}

Transport:
  - Default (--serve): starts a local WebSocket server on ws://0.0.0.0:8765.
    Just switch the app to "WebSocket" mode and watch it draw!
  - Client mode (--url ws://localhost:8765): connects to `npm run bridge` (ws-hub.mjs).

Examples:
  python bridge/test_ws_sender.py
  python bridge/test_ws_sender.py --mode imu
  python bridge/test_ws_sender.py --url ws://localhost:8765 --mode coords
"""

import argparse
import asyncio
import json
import math
import random
import sys
import time

try:
    import websockets  # type: ignore
except ImportError:
    print("Missing dependency: websockets")
    print("Install with: pip install websockets")
    sys.exit(1)


def make_packet(mode: str, t: float) -> dict:
    if mode == "imu":
        # Simulated handheld ESP32 + MPU6050 figure-8 with tiny realistic hand tremor
        jitter_x = random.uniform(-0.35, 0.35)
        jitter_y = random.uniform(-0.35, 0.35)
        yaw = math.sin(t * 1.1) * 32.0 + jitter_x
        pitch = math.sin(t * 2.2) * 18.0 + jitter_y
        roll = math.cos(t * 0.9) * 6.0
        spray = math.sin(t * 0.7) > -0.35
        intensity = 0.55 + 0.4 * (0.5 + 0.5 * math.cos(t * 1.6))
        return {
            "yaw": round(yaw, 3),
            "pitch": round(pitch, 3),
            "roll": round(roll, 3),
            "spray": spray,
            "intensity": round(intensity, 3),
        }

    # Normalized coordinates (0..1) drawing a smooth breathing rose curve
    r = 0.28 + 0.08 * math.sin(t * 2.4)
    x = 0.5 + math.cos(t * 1.35) * r * 1.15
    y = 0.5 + math.sin(t * 2.0) * r * 0.85
    active = math.sin(t * 0.55) > -0.55
    intensity = 0.5 + 0.45 * (0.5 + 0.5 * math.sin(t * 1.9))
    return {
        "x": round(x, 4),
        "y": round(y, 4),
        "active": active,
        "intensity": round(intensity, 3),
    }


async def stream_to_socket(ws, mode: str, hz: float) -> None:
    interval = 1.0 / max(1.0, hz)
    start = time.perf_counter()
    while True:
        t = time.perf_counter() - start
        payload = json.dumps(make_packet(mode, t))
        await ws.send(payload)
        await asyncio.sleep(interval)


async def run_server(host: str, port: int, mode: str, hz: float) -> None:
    async def handler(websocket):
        print(f"[Test WS Server] Canvas connected! Streaming '{mode}' @ {hz:.0f} Hz...")
        try:
            await stream_to_socket(websocket, mode, hz)
        except websockets.ConnectionClosed:
            print("[Test WS Server] Canvas disconnected.")

    async with websockets.serve(handler, host, port):
        print(f"[Test WS Server] Listening on ws://{host}:{port} (mode={mode}, {hz:.0f} Hz)")
        print("[Test WS Server] Open VELT (Auto / Controller mode) to receive packets")
        await asyncio.Future()


async def run_client(url: str, mode: str, hz: float) -> None:
    print(f"[Test WS Client] Connecting to {url} (mode={mode}, {hz:.0f} Hz)...")
    async with websockets.connect(url) as ws:
        print("[Test WS Client] Connected! Streaming packets (Ctrl+C to stop)...")
        await stream_to_socket(ws, mode, hz)


async def main() -> None:
    parser = argparse.ArgumentParser(description="Test WebSocket sender for VELT")
    parser.add_argument("--mode", choices=["coords", "imu"], default="coords", help="Packet format")
    parser.add_argument("--hz", type=float, default=60.0, help="Send frequency in Hz (default: 60)")
    parser.add_argument("--host", default="0.0.0.0", help="Bind host in server mode")
    parser.add_argument("--port", type=int, default=8765, help="Port in server mode")
    parser.add_argument("--url", default=None, help="Connect to an existing WS Hub URL instead of serving")
    args = parser.parse_args()

    if args.url:
        await run_client(args.url, args.mode, args.hz)
    else:
        await run_server(args.host, args.port, args.mode, args.hz)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n[Test Sender] Stopped.")
