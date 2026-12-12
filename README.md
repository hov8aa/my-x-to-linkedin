# x-to-linkedin

Based on [sahilypatel/x-to-linkedin](https://github.com/sahilypatel/x-to-linkedin) (MIT). This copy runs entirely on GitHub's schedule and also cross-posts quotes, polls and videos.

Every time you post on X, the post shows up on your personal LinkedIn within about 30 minutes.

- Standalone posts, quotes, polls and posts with videos or GIFs are cross-posted. Replies and reposts are skipped.
- Quotes: a line linking to the quoted post is added. Polls: the choices are listed, with a link to vote on X.
- Videos and GIFs are uploaded to LinkedIn natively. If LinkedIn rejects one (for example, shorter than 3 seconds), the post goes out with a link to watch it on X.
- One image: attached as-is.
- Several images: turned into a PDF, which LinkedIn shows as a swipeable carousel.
- AI looks at the caption and the images and writes the carousel title. Lowercase captions get lowercase titles.
- GitHub Actions does everything, on GitHub's own schedule every 30 minutes. No computer needs to stay on.

## What it costs

| Piece | Cost |
| --- | --- |
| Reading your X posts ([FxTwitter](https://github.com/FxEmbed/FxEmbed), no key) | Free |
| Posting to LinkedIn (official "Share on LinkedIn" API) | Free |
| GitHub Actions, every 30 minutes | About 1,440 minutes a month, inside GitHub Free's 2,000 for a private repo. Every 15 minutes would need a public repo. |
| AI carousel titles (optional, OpenAI or xAI) | A fraction of a cent per post |

## Setup (about 15 minutes)

You need Node 20.12+ and the [GitHub CLI](https://cli.github.com/) (`gh auth login`).

**1. Copy this repo.** Click **Use this template** and create a repo (private works at the 30-minute schedule). Clone it, then:

```bash
npm install
cp .env.example .env
```

Put your X username in `.env` as `X_HANDLE`.

**2. Create a LinkedIn app** at [linkedin.com/developers/apps](https://www.linkedin.com/developers/apps).

- LinkedIn asks you to link the app to a Company Page. Any page you admin works; nothing gets posted there. Posts go to your personal profile.
- On the **Products** tab, add **Share on LinkedIn** and **Sign In with LinkedIn using OpenID Connect**. Both are approved instantly.
- On the **Auth** tab, add `http://localhost:8765/callback` as a redirect URL, and copy the Client ID and Client Secret into `.env`.

**3. Connect your LinkedIn account:**

```bash
npm run auth
```

Approve in the browser. Your token is saved to `.env`.

**4. (Optional) AI titles.** Add an `OPENAI_API_KEY` (or `XAI_API_KEY`) to `.env`. Without one, the carousel title is the first line of your post. The title instructions are in [`src/title-prompt.md`](src/title-prompt.md), so edit them to match your voice.

**5. Try it without posting:**

```bash
npm run dry-run -- --tweet <id of one of your X posts>
```

This prints what would be posted and saves any PDF to `out/` so you can check it.

**6. Put the secrets on GitHub and run it once.**

```bash
gh variable set X_HANDLE --body "your_x_username"
for k in LINKEDIN_ACCESS_TOKEN LINKEDIN_PERSON_URN LINKEDIN_TOKEN_EXPIRES_AT OPENAI_API_KEY; do
  gh secret set $k --body "$(grep "^$k=" .env | cut -d= -f2-)"
done
gh workflow run crosspost.yml
```

The first run only records your latest X post. Everything you post after that gets cross-posted.

After that, GitHub runs the workflow by itself every 30 minutes (`schedule` in [`.github/workflows/crosspost.yml`](.github/workflows/crosspost.yml)). GitHub sometimes runs scheduled jobs late or skips one when it is busy; the next run catches up, so nothing is lost, it just arrives later.

If you make the repo public, GitHub turns off scheduled workflows after 60 days without commits. The script touches `state.json` every 30 days so that never happens. If it ever does, re-enable it from the Actions tab.

## Every 60 days

LinkedIn tokens expire after 60 days. A week before, the workflow shows a warning. To renew, run `npm run auth` again and rerun the `gh secret set` loop.

## Posting an older X post

Add it to `scheduled` in `state.json` and push. The `title` is optional.

```json
{ "tweetId": "1234567890", "at": "2026-12-09T09:30:00+05:30", "title": "10 Viral Hooks You Can Steal" }
```

Run `git pull` before editing, since the workflow commits `state.json` as it goes.

## Good to know

- FxTwitter is free and unofficial. If it ever breaks, the official X API charges about $0.001 per post when you read your own posts. Only `fetchRecentPosts` and `fetchPost` in `src/crosspost.js` would need to change.
- At most one post goes out per run (`MAX_POSTS_PER_RUN`), so a burst of X posts arrives on LinkedIn spaced out.
- Hashtags and @mentions come through as plain text. Posts longer than 3,000 characters are cut off; the quote, poll or video line at the end is always kept.
- A post with both a video and photos goes to LinkedIn with the video only.
