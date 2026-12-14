"""Environment and application configuration for AutoKal."""
from __future__ import annotations

import os
from pathlib import Path
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")


class Settings:
    SUPABASE_URL: str = os.environ.get("SUPABASE_URL", "").rstrip("/")
    SUPABASE_PUBLISHABLE_KEY: str = os.environ.get("SUPABASE_PUBLISHABLE_KEY", "")
    HOST: str = os.environ.get("AUTOKAL_HOST", "127.0.0.1")
    PORT: int = int(os.environ.get("AUTOKAL_PORT", "8765"))
    DEVICE_ONLINE_TIMEOUT_SECONDS: int = int(
        os.environ.get("AUTOKAL_DEVICE_TIMEOUT", "60")
    )
    DEMO_CSV_PATH: Path = BASE_DIR / "Demo csv.csv"

    def validate(self) -> None:
        if not self.SUPABASE_URL or not self.SUPABASE_PUBLISHABLE_KEY:
            raise RuntimeError(
                "Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY in .env"
            )


settings = Settings()
