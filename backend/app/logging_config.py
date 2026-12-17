from __future__ import annotations

import json
import logging
import sys
from datetime import UTC, datetime

from .version import SERVICE_ID, VERSION

_RESERVED = set(logging.makeLogRecord({}).__dict__)


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        document: dict[str, object] = {
            "timestamp": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "level": record.levelname.lower(),
            "serviceId": SERVICE_ID,
            "version": VERSION,
            "message": record.getMessage(),
        }
        for key, value in record.__dict__.items():
            if key not in _RESERVED and key not in {"args", "msg"} and value is not None:
                document[key] = value
        if record.exc_info:
            exception_type = record.exc_info[0]
            if exception_type is not None:
                document["exception"] = exception_type.__name__
        return json.dumps(document, ensure_ascii=False, default=str)


def configure_logging() -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("uvicorn.access").handlers.clear()
