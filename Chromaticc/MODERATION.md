# Moderation

Chromaticc takes uploads, so it needs a moderation path. This is what exists
now, what it can actually do, and what you must do the day someone uploads
something illegal.

## The one thing to understand first

**There is no such thing as a reliable CSAM detector you can bolt onto a site.**

Image classifiers are good at "this looks like blood" and terrible at "this is
a crime scene photo of a child". Every serious platform detects known child
sexual abuse material by **matching file hashes** against a vetted database of
material that was already identified and removed — PhotoDNA (Microsoft), CSAI
Match (Google), or a regional hotline's hash list. Access to those databases is
granted to platforms, not to anyone who asks, and you are expected to report
matches to the authorities.

So the pipeline here is three separate things:

| Layer | What it does | What it can't do |
|---|---|---|
| `Sightengine` classifier | gore, explicit nudity, suggestive imagery | recognise illegal content |
| `blocked_hashes` table | refuses media that was already confirmed bad | know what it hasn't seen |
| `reports` table + alert | a human flags a page, you look | replace looking |

That is the honest version. Anything claiming more is selling you something.

## What is actually scanned

Every file and every hotlinked image that can appear on a page, one path each:

| Surface | Goes through the scanner? | How |
|---|---|---|
| Avatar upload | yes | `/api/upload` |
| Page background (uploaded file) | yes | `/api/upload` |
| Widget image / video / audio (uploaded file) | yes | `/api/upload`, same handler for every widget |
| Cursor, favicon, OG image (uploaded file) | yes | `/api/upload` |
| File hosted at `/f/<id>` | when a provider is configured and it fits the ceiling — the result is advisory | `/api/upload?host=1`, then the admin **files** queue |
| Avatar pasted as a URL | yes | fetched and scanned on profile save |
| `seo.ogImage` pasted as a URL | yes | fetched and scanned on profile save |
| Background / image widget pasted as a URL | yes | fetched and scanned on layout save |
| Audio | logged, not classified | sound cannot carry an image |
| Raw HTML/CSS/JS in the `code` widget | limited | the frame may only load media from the blob store — see below |

Hard limits on **page media** (`/api/upload`), because a scan that cannot run
must never be reported as a pass:

- Images above **12 MB** are refused *with a scanner configured*. That is
  Sightengine's documented image ceiling (`check.json`); past it the API errors,
  and an error used to be logged as `review` while the file was still written to
  blob storage.
- Videos above **50 MB** are refused with a scanner on, and go to
  `video/check-sync.json`, not `check.json`. `check.json` is image-only, so
  every video previously came back as a provider error and was stored unscanned.
- A page media file whose scan *fails* (provider 5xx, timeout) is refused, not
  stored. `review` is only for a real low-confidence verdict. The file host has
  no such refusal: it is review-first and queues everything instead.
- On **page media** (`/api/upload`), with no provider configured, images and
  video are accepted and the event is logged as `moderation-not-configured`;
  `MODERATION_ENFORCE=1` makes that a refusal instead. The file host is
  review-first and never refuses on a scan — see below.
- Only `image/*`, `video/*` and `audio/*` are accepted. SVG is refused because
  an SVG can carry script.
- Uploading needs a signed-in session. It used to be anonymous, which let anyone
  push files into this project's blob storage without an account.

### The `code` widget

The code widget renders author-written HTML/CSS/JS on the page, so it can contain
`<img src="…">` pointing anywhere and no file-level scanner can read it. It is
closed at the frame instead: the sandboxed `srcdoc` carries a Content-Security-
Policy of

```
default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
img-src https://*.blob.vercel-storage.com;
media-src https://*.blob.vercel-storage.com; connect-src https:
```

so images and video may only come from this project's blob store, where every
file already passed the upload gate. That covers static `src`, CSS `url()` and
anything the widget's own JavaScript builds later, and `data:` is excluded too —
base64 is still an image. What it also blocks: external fonts, remote iframes and
`data:` images. Upload the image through the image widget and reference its blob
URL if you need one in custom code.

### Kill switch

`UPLOADS_DISABLED=1` in Vercel → Settings → Environment Variables stops every
upload immediately, with no deploy. Existing pages keep rendering. Use it the
moment someone threatens to upload something, then investigate.

## What is wired up

- `api/_lib.js` — shared server helpers: the pool, session lookup, hash
  blocklist check, Sightengine call, verdict (`allow` / `review` / `block`),
  event log, webhook alert.
- `api/upload.js` — runs every file through it **before** `put()`. A `block`
  never reaches blob storage and the temp file is deleted.
- `api/report.js` — public reporting endpoint. `csam` reports are stored as
  `critical` and alerted immediately.
- `scripts/setup-db.sh` — creates `blocked_hashes`, `moderation_events` and
  `reports` in whatever `DATABASE_URL` points at.
- `public/report.html` — the form users land on.

## Setup

1. Run the schema (`DATABASE_URL` needs to be exported in this shell):

   ```bash
   ./scripts/setup-db.sh
   ```

2. Create a Sightengine account and take the free tier (it covers a few
   thousand checks a month), then set these in Vercel → Project → Settings →
   Environment Variables:

   | Variable | Required | Default |
   |---|---|---|
   | `SIGHTENGINE_USER` | yes, to scan | — |
   | `SIGHTENGINE_SECRET` | yes, to scan | — |
   | `MODERATION_MODELS` | no | `nudity-2.1,offensive-2.0,gore-2.0` |
   | `MODERATION_GORE_THRESHOLD` | no | `0.6` |
   | `MODERATION_NSFW_THRESHOLD` | no | `0.65` |
   | `MODERATION_SUGGESTIVE_THRESHOLD` | no | `0.9` |
   | `MODERATION_ENFORCE` | no | off — `1` makes page media that can't be scanned a refusal (the file host is review-first and ignores it) |
   | `MODERATION_WEBHOOK_URL` | no | Discord webhook for flags |
   | `REPORT_SALT` | no | salts the reporter hash |

3. Redeploy so the env vars are picked up.

Without credentials the site still works: uploads are allowed, the event is
logged as `moderation-not-configured`, and nothing is scanned. Set
`MODERATION_ENFORCE=1` once the credentials are in, so a provider outage fails
closed instead of open.

## Reviewing

```sql
-- what needs a human
SELECT id, user_id, page, verdict, reason, round(score, 3), created_at
FROM moderation_events
WHERE reviewed = false AND verdict <> 'allow'
ORDER BY created_at DESC;

-- hide it, then confirm the hash so the same file is refused forever
INSERT INTO blocked_hashes (hash, reason, note)
VALUES ('<hash from the row above>', 'gore', 'review #123');
UPDATE moderation_events SET reviewed = true, reviewed_by = 'you' WHERE id = 123;
```

A `block` verdict refuses page media at upload; on the file host it is stored
and flagged in the admin queue instead. A `review` verdict is stored and flagged
— that is deliberate, so that a false positive on a suggestive photo doesn't
break someone's page. Look at the queue.

## The file host

`/host` takes a file and hands back `/f/<id>`. It has a different risk profile
from a page upload — a page image appears on a page a human made, while a
hosted file is anonymous-by-link and can be dropped anywhere — so its type
rules are stricter, not the same.

It is **not** a general file host:

| | |
|---|---|
| Signed in | yes — a free account, so every upload has an owner |
| Types | PNG, JPEG, GIF, WebP, MP4, WebM, MOV, MP3, OGG, WAV, FLAC, M4A — decided by magic bytes, never by the filename |
| Refused outright | SVG, HTML/XML, PDF, ZIP and other archives, executables |
| Size | 50 MB a file free / 200 MB content hoster — nothing is refused for being too large to scan |
| Volume | 20 files per account per rolling 24 hours, one at a time |
| Images and video | scanned with `scanUpload` when a provider is configured and the file is inside its 12 MB / 50 MB ceiling; the result is advisory |
| Audio | logged, not classified |
| Review | every row is listed in the admin **files** tab; remove one and the link answers 451 and its slices are freed |

Why those limits:

- **HTML, SVG and PDF** can execute or embed on our own origin, which turns a
  file host into an XSS delivery service.
- **Archives** move a hundred unscanned files through one request.
- **Video** is accepted as MP4, WebM or MOV — a container, not a script — and is
  scanned when a provider is configured. It is never served as anything but the
  video type the bytes proved.

The bytes are stored and served with the content type **we** derived from them,
under `nosniff`, so a file named `.png` that is really an HTML page is refused
rather than served.

The host is **review-first, not gate-first**. A scan is advisory: it stamps the
row `allow`, `review` or `block`, records why, and the file is stored either
way. A file past the provider's ceiling is stored with `too-large-to-scan`; a
deployment with no keys records `moderation-not-configured`. Nothing is refused
for a scan that could not run — the type allowlist is the check that cannot be
skipped, because it is what keeps script off our origin.

Every upload is in the admin **files** tab, newest unreviewed first, with its
owner, type, size, verdict and reason. `mark reviewed` clears it from the
queue; `remove` blocks the link (451), deletes the stored slices and deletes an
old blob copy. That queue is the manual verification — the model is a hint, not
the gate.

### Takedown

The shortlink resolves through `host_files`, and that is the point — the link
is the switch.

```sql
-- stops /f/<id> immediately (451); the bytes stay for evidence
UPDATE host_files SET status = 'blocked' WHERE id = '<id>';

-- and refuse those exact bytes everywhere, forever
INSERT INTO blocked_hashes (hash, reason, note)
SELECT hash, 'csam', 'host <id>' FROM host_files WHERE id = '<id>'
ON CONFLICT (hash) DO UPDATE SET reason = EXCLUDED.reason;

-- once the case is closed: drop the row, then delete the blob by its url
DELETE FROM host_files WHERE id = '<id>';
```

`HOSTING_DISABLED=1` stops new uploads with no deploy. It does **not** break
links people already posted — a kill switch that kills every posted link is one
nobody pulls.

**Honest limits.** A resolved link is a 302 to blob storage, so anyone holding
the raw blob URL is unaffected by a takedown of the shortlink. Deleting the blob
is the only thing that removes the bytes, and it stays a manual step on purpose:
delete evidence before a report and that is its own problem.

## If someone uploads CSAM

This is the part that matters and it is not a code problem.

1. **Do not open it, do not screenshot it, do not send it to anyone.** Viewing
   or sharing it is a crime in most jurisdictions, including to "check".
2. **Preserve, don't delete.** Keep the file and the account records
   (user id, IP, timestamps, upload log) in restricted storage. Deleting
   evidence before a report is its own problem.
3. **Remove it from public view immediately** — take the page down, don't just
   hide the widget.
4. **Report to the authority that handles this**, today, not "when you get to
   it":
   - US: NCMEC CyberTipline — <https://report.cybertip.org> (18 U.S.C. § 2258A
     makes reporting by providers mandatory)
   - UK: IWF — <https://report.iwf.org.uk>, or the police
   - EU/elsewhere: your national hotline via <https://www.inhope.org>
5. **Tell your host.** Vercel and the blob provider have abuse channels and
   their own obligations.
6. **Get actual legal advice.** This file is engineering notes, not a legal
   opinion, and the rules differ by country and by how your site is
   incorporated.

## Getting real hash matching

Once the site is big enough to justify it:

- **Cloudflare CSAM Scanning Tool** — free, but only for domains proxied
  through Cloudflare. It scans uploads, quarantines matches and reports to
  NCMEC for you. This is the cheapest real answer for a small site.
- **PhotoDNA Cloud Service** (Microsoft) — requires an application and a
  moderation policy.
- **Google CSAI Match** — partner access, for platforms with volume.

Until one of those is in place, the pipeline above plus a human reading reports
is the correct level of defence. Don't advertise a detector you don't have.

## False positives

Gore thresholds will flag medical photos and horror art. Explicit-nudity
thresholds will flag art and swimming photos. That is why `block` is reserved
for high-confidence scores and everything else lands in `review` with the
uploader's page attached, so you can judge it in context.
