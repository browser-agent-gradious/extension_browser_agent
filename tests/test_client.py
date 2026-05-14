import asyncio
import websockets
import json

async def test():
    uri = "ws://localhost:8000/ws/voice"

    async with websockets.connect(uri) as ws:
        # Step 1: Init
        await ws.send(json.dumps({"type": "init", "session_id": "test-001"}))
        print("Sent init")

        # Step 2: Send audio file as binary
        with open("test_audio.webm", "rb") as f:
            audio_bytes = f.read()

        await ws.send(audio_bytes)
        print(f"Sent {len(audio_bytes)} bytes of audio")

        # Step 3: Read responses
        for _ in range(3):  # read up to 3 messages
            try:
                msg = await asyncio.wait_for(ws.recv(), timeout=15.0)
                print("Response:", msg)
            except asyncio.TimeoutError:
                print("No more messages")
                break

asyncio.run(test())