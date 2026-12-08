"""CLI helper to seed initial team accounts into data/app.db and generate APP_SECRET_KEY."""

from __future__ import annotations

import argparse
import secrets
import sys

from config import load_settings
from db import VALID_TABS, Database


def main() -> int:
    parser = argparse.ArgumentParser(description="Seed initial users for UK School Outreach.")
    parser.add_argument("--gen-secret", action="store_true", help="Print a new random APP_SECRET_KEY and exit.")
    parser.add_argument("--admin-user", default="admin", help="Admin username/email (default: admin)")
    parser.add_argument("--admin-pass", default="", help="Admin password (prompted or generated if omitted)")
    parser.add_argument("--admin-display-name", default="Admin", help="Admin display name (default: Admin)")
    parser.add_argument("--admin-tab", default=VALID_TABS[0], help="Admin assigned tab")
    parser.add_argument("--admin-only", action="store_true", help="Create only the admin account (skip default intern accounts)")
    parser.add_argument("--default-pass", default="ChangeMe123!", help="Default password for seeded intern accounts")
    args = parser.parse_args()

    if args.gen_secret:
        print(secrets.token_urlsafe(32))
        return 0

    settings = load_settings()
    if not settings.app_secret_key:
        print("[ERROR] APP_SECRET_KEY is not set in .env. Generate one with: python seed_users.py --gen-secret", file=sys.stderr)
        return 1

    db = Database()
    seed_accounts = [
        {
            "username": args.admin_user,
            "password": args.admin_pass or args.default_pass,
            "display_name": args.admin_display_name,
            "role": "admin",
            "assigned_tab": args.admin_tab,
        },
    ]
    if not args.admin_only:
        seed_accounts.extend([
            {
                "username": "intern1",
                "password": args.default_pass,
                "display_name": "Intern 1",
                "role": "intern",
                "assigned_tab": VALID_TABS[0],
            },
            {
                "username": "intern2",
                "password": args.default_pass,
                "display_name": "Intern 2",
                "role": "intern",
                "assigned_tab": VALID_TABS[1],
            },
            {
                "username": "intern3",
                "password": args.default_pass,
                "display_name": "Intern 3",
                "role": "intern",
                "assigned_tab": VALID_TABS[2],
            },
        ])

    for acc in seed_accounts:
        existing = db.get_user_by_username(acc["username"])
        if existing:
            print(f"Skipping existing user: {acc['username']} ({existing.assigned_tab})")
            continue
        user = db.create_user(
            username=acc["username"],
            password=acc["password"],
            display_name=acc["display_name"],
            role=acc["role"],
            assigned_tab=acc["assigned_tab"],
            dry_run=True,
            secret_key=settings.app_secret_key,
        )
        print(f"Created {user.role}: {user.username} | Display={user.display_name} | Tab={user.assigned_tab}")

    print("\nDone! Log in and update each user's Display Name and SMTP/IMAP settings in 'My Settings'.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
