import os
import httpx
from dotenv import load_dotenv
from supabase import Client, create_client

load_dotenv()

_client: Client | None = None


def get_supabase() -> Client:
    """Return a shared Supabase client initialized from environment variables."""
    global _client
    if _client is None:
        url = os.environ.get("SUPABASE_URL")
        key = os.environ.get("SUPABASE_PUBLISHABLE_KEY")
        if not url or not key:
            raise RuntimeError(
                "Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY in environment / .env"
            )
        _client = create_client(url, key)
    return _client


def check_connection() -> dict:
    """Verify connectivity and publishable API key against the live Supabase project."""
    client = get_supabase()
    response = httpx.get(
        f"{client.auth_url}/settings",
        headers={"apikey": client.supabase_key},
        timeout=10.0,
    )
    response.raise_for_status()
    return {
        "status_code": response.status_code,
        "url": client.supabase_url,
    }


if __name__ == "__main__":
    info = check_connection()
    print(f"Connected to Supabase: {info}")
