"""Root FastAPI ASGI entrypoint for Vercel native FastAPI deployment."""
from backend.main import app

__all__ = ["app"]
