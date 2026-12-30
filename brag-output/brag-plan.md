# brag-plan.md — TNC Nursing launch video

## Input
Project: TNC Nursing (this repo) — nursing exam-prep platform on https://tncc.sunlo.xyz
Focus for this cut: the newly added **referral program** + **web push notifications**, and the **new domain**.

## One sentence
TNC Nursing is a focused exam-prep platform where nurses watch video classes, take quizzes, track streaks, and now invite friends to unlock extra free premium time.

## Audience / value
Nursing students preparing for exams who want structured video content and a reason to bring their study group along.

## What sets it apart
Every referral that upgrades earns the inviter a **whole extra week of premium** — automatically extended, no codes to chase.

## The hook (first 2s)
Beat 1: a referral code flips into "+1 week premium" with a satisfying tick. No logo first — the reward lands before the product name.

## Tone
`default` — punchy, playful, clean. Music ~120 BPM, every cut on the beat.

## Visual identity (from the repo)
- Brand gradient `tnc-brand-gradient` (deep blue → indigo), amber accent `tnc-amber-gradient`
- Cards: white, 2xl radius, soft shadow, slate text
- Type: heavy black headings, slate-950; emerald for success states
- Reads as: clean study app, not corporate SaaS

## Storyboard (20s, 30fps = 600 frames)

| # | Time | Scene | On screen | Motion |
|---|---|---|---|---|
| 1 | 0.0–2.5s | Hook | “Refer a friend.” → code chip morphs to “+1 week premium ✓” | chip flips, emerald tick pops |
| 2 | 2.5–6.0s | Reveal | TNC Nursing wordmark + “Exam prep that rewards your study group” on brand gradient | wordmark scales in, tagline wipes |
| 3 | 6.0–10.0s | Highlight 1 — Referral | Reference the real `/referral` UI: code field, “Copy link”, stats cards (Referred / Rewards earned / Pending) | code types in, copy toast “Copied!”, counters tick up |
| 4 | 10.0–14.0s | Highlight 2 — Push alerts | Simulated phone notification: “New batch alert” / “Exam reminder” sliding in over app | bell pulse, notification slides + settles |
| 5 | 14.0–17.0s | Reward proof | “They upgrade → you get 1 week premium” with premium-extend badge | badge stamps, expiry date extends |
| 6 | 17.0–20.0s | Punchline / outro | New home: `tncc.sunlo.xyz` + “Study. Share. Get rewarded.” CTA button | URL underline sweep, CTA press |

Durations sum to 20.0s. Cuts at 2.5 / 6 / 10 / 14 / 17 on the 120 BPM grid.

## Music
One piece at 120 BPM: soft kick + hats, warm bass, a light pluck melody, and a single tick/whoosh on each cut in the same key. Effects blended under music, nothing spiky.

## Readability
Each headline held settled ≥0.3s per word from fully-on-screen before any cut.

## Share caption
> TNC Nursing now rewards your study group — refer a friend, and when they upgrade you get a whole extra week of premium. Plus get exam reminders and new-batch alerts straight on your phone. tncc.sunlo.xyz

## Build notes for whoever renders
- Reuse the repo's real styles (`tnc-brand-gradient`, `tnc-amber-gradient`, card classes) and the `/referral` + `/notifications` page markup; do not invent claims.
- Use placeholder referred-user rows only; never real user data.
- Capture with a headless browser at 1920×1080 (or 1080×1920 for vertical); compose in-browser per frame as a pure function of time; render with ffmpeg, poster as frame 0.
- Deliver: `brag.mp4`, `brag.jpg`, `share-copy.txt`.
