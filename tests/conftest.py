from __future__ import annotations

import os
import tempfile

_TEST_DATA_DIR = tempfile.mkdtemp(prefix="imou-viewer-tests-")
os.environ.setdefault("DATA_DIR", _TEST_DATA_DIR)
os.environ.setdefault("BASE_PATH", "/services/imou-camera-viewer/")
os.environ.setdefault("PLATFORM_MODE", "standalone")
os.environ.setdefault("MEDIAMTX_API_URL", "http://127.0.0.1:9")
os.environ.setdefault("MEDIAMTX_HLS_URL", "http://127.0.0.1:9")
# TV mosaic (0.2.0): never reach a real Domofon hub or run a real ffmpeg in tests.
os.environ.setdefault("DOMOFON_HUB_URL", "http://127.0.0.1:9")
os.environ.setdefault("FFMPEG_PATH", "/nonexistent/ffmpeg")
os.environ.setdefault("MOSAIC_ALWAYS_ON", "false")
