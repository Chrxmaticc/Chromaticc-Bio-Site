# Wildcard username subdomains

Every profile also answers on `username.<domain>` — for example `chrx.chromati.cc.cd` and
`chrx.chromati.cc.cd/music`. Path URLs (`/chrx`, `/chrx/music`) keep working exactly as before.

## How it resolves

`api/profile.js` looks at the request host before anything else:

1. It strips the port and takes `x-forwarded-host` when Vercel provides it.
2. For each base in `PROFILE_WILDCARD_DOMAINS` (comma-separated, default `chromati.cc.cd`) it
   checks whether the host ends with `.<base>`.
3. The label in front becomes the username. `www`, `api`, `app`, `admin`, `dashboard`, `mail`,
   `cdn`, `assets`, `static`, `report`, `account` and `accounts` are reserved and never resolve
   to a user.
4. On a subdomain, page paths are root-relative: `/` is home, `/music` is the page with slug
   `music`, and the tab links point at `/music` instead of `/chrx/music`.

Anything else (the apex domain, the Vercel preview host, `*.vercel.app`) goes through the
normal `/username` and `/username/page` lookup.

## Setup

1. Vercel → Project → **Domains**: add `chromati.cc.cd` and `*.chromati.cc.cd`.
2. DNS: a wildcard record pointing at Vercel — `*.chromati.cc.cd CNAME cname.vercel-dns.com`
   (or the A record Vercel shows for the apex).
3. Wait for Vercel to issue the wildcard certificate; it covers one label, so
   `chrx.chromati.cc.cd` works but `a.b.chromati.cc.cd` is rejected on purpose.
4. Optional: set `PROFILE_WILDCARD_DOMAINS` in the deployment's environment variables if the
   base changes or if more than one root domain should serve usernames.

No code change is needed per user — a new account is live on its subdomain as soon as the
record exists. Renaming a username frees the old subdomain for whoever takes it.

## The per-page switch

Pages → **wildcard subdomain** turns it off for one account. It is stored as
`settings.wildcard` in the layout and defaults to on. While it is off, a request to
`username.<base>` answers `302` to `https://<base>/username` (or `/username/page`), so links
never break — the page just stops owning the subdomain. `/username` keeps working either way.

## Aliases and hidden mode

A hidden profile publishes an alias instead of the account handle:

- `sequential` → `anon-0001` style, from the account id
- `random` / `auto` → a stable `ghost-1234` handle
- `invite` → `invite-48213`
- `custom` → whatever the owner picked, lowercased to `[a-z0-9_-]`

Saving hidden mode writes the alias to `users.alias`, so `alias.<base>` and `/alias` both
resolve. Aliases are checked against every username and alias first; a name someone else
already holds is refused with a suggestion instead of being taken over. Turning hidden mode
off leaves the alias in place, so the page does not silently move.

