import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { PDFDocument } from "pdf-lib";

const env = process.env;
const HANDLE = (env.X_HANDLE ?? "").replace(/^@/, "").toLowerCase();
const DRY_RUN = env.DRY_RUN === "1";
const MAX_POSTS_PER_RUN = Number(env.MAX_POSTS_PER_RUN || 1);
const LINKEDIN_VERSION = env.LINKEDIN_VERSION || "202609";
const LINKEDIN_TOKEN = env.LINKEDIN_ACCESS_TOKEN;
const LINKEDIN_AUTHOR = env.LINKEDIN_PERSON_URN;
const LINKEDIN_MAX_CHARS = 3000;
const PDF_PAGE_WIDTH = 1080;
const STATE_FILE = new URL("../state.json", import.meta.url);
const OUT_DIR = new URL("../out/", import.meta.url);
const TITLE_PROMPT_FILE = new URL("./title-prompt.md", import.meta.url);
const FX_API = "https://api.fxtwitter.com/2";

// ---------- X (via FxTwitter, no key needed) ----------

async function fxGet(path, isValid, attempts = 4) {
  for (let i = 1; ; i++) {
    const res = await fetch(`${FX_API}${path}`, { headers: { "user-agent": "x-to-linkedin" } });
    const body = res.ok ? await res.json().catch(() => null) : null;
    if (body && isValid(body)) return body;
    if (i >= attempts) throw new Error(`FxTwitter ${path} failed (HTTP ${res.status})`);
    await sleep(1000 * 2 ** i);
  }
}

// with_replies=1: the plain timeline has returned 500/404 for every account since
// 2026-12-10 (FxEmbed issue #2850), while the with-replies timeline still works.
// Replies are skipped later by skipReason, so including them changes nothing else.
async function fetchRecentPosts() {
  const body = await fxGet(`/profile/${HANDLE}/statuses?count=20&with_replies=1`, (b) => b.results?.length > 0);
  return body.results;
}

async function fetchPost(id) {
  const body = await fxGet(`/status/${id}`, (b) => b.status);
  return body.status;
}

const isOwnPost = (t) => t.author?.screen_name?.toLowerCase() === HANDLE && !t.reposted_by;

// Quotes, polls and videos are cross-posted. Only replies and empty posts are skipped
// (reposts are already filtered out by isOwnPost).
function skipReason(t) {
  if (t.replying_to) return "reply";
  if (!t.text?.trim() && !t.media?.all?.length && !t.quote && !t.poll) return "empty";
  return null;
}

// Extra lines appended after the post text, so the LinkedIn post still makes sense.
// quoteDesc: optional one-line AI description of the quoted post ("on ..."), see describeQuote.
function postSuffix(t, { videoFailed = false, quoteDesc = null } = {}) {
  const parts = [];
  if (t.poll?.choices?.length) {
    parts.push(`📊 Poll on X:\n${t.poll.choices.map((c) => `• ${c.label}`).join("\n")}\nVote here: ${t.url}`);
  }
  if (t.quote) {
    const handle = t.quote.author?.screen_name;
    const who = handle?.toLowerCase() === HANDLE ? " my earlier post" : handle ? ` @${handle}` : "";
    if (!t.quote.url) parts.push("↪ Quoted post is no longer available");
    else if (quoteDesc) parts.push(`↪ Quoting${who}, ${quoteDesc}\n${t.quote.url}`);
    else parts.push(`↪ Quoting${who}: ${t.quote.url}`);
  }
  if (videoFailed) parts.push(`🎥 Watch the video on X: ${t.url}`);
  return parts.length ? `\n\n${parts.join("\n\n")}` : "";
}

// First playable MP4 (H.264) of the post's first video or GIF, smallest-to-best within LinkedIn's limit.
const LINKEDIN_VIDEO_MAX_BYTES = 500 * 1024 * 1024;
function pickVideo(t) {
  const v = t.media?.videos?.[0];
  if (!v) return null;
  const mp4s = (v.formats ?? [])
    .filter((f) => f.container === "mp4" && (!f.codec || f.codec === "h264") && f.url)
    .filter((f) => !f.size || f.size <= LINKEDIN_VIDEO_MAX_BYTES)
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  return { url: mp4s[0]?.url ?? v.url, video: v };
}

// ---------- LinkedIn ----------

async function linkedin(method, path, body) {
  const res = await fetch(`https://api.linkedin.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${LINKEDIN_TOKEN}`,
      "linkedin-version": LINKEDIN_VERSION,
      "x-restli-protocol-version": "2.0.0",
      ...(body && { "content-type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
  if (res.status === 401) {
    throw new Error("LinkedIn token is invalid or expired. Run `npm run auth` and update the secrets.");
  }
  return res;
}

async function linkedinOk(method, path, body) {
  const res = await linkedin(method, path, body);
  if (!res.ok) throw new Error(`LinkedIn ${method} ${path} -> ${res.status}: ${await res.text()}`);
  return res;
}

// kind is "images" or "documents"
async function uploadAsset(kind, bytes) {
  const init = await linkedinOk("POST", `/rest/${kind}?action=initializeUpload`, {
    initializeUploadRequest: { owner: LINKEDIN_AUTHOR },
  });
  const { value } = await init.json();
  const urn = value.image ?? value.document;

  const upload = await fetch(value.uploadUrl, {
    method: "PUT",
    headers: { authorization: `Bearer ${LINKEDIN_TOKEN}`, "content-type": "application/octet-stream" },
    body: bytes,
  });
  if (!upload.ok) throw new Error(`LinkedIn upload of ${urn} failed: ${upload.status} ${await upload.text()}`);

  await waitUntilAvailable(kind, urn);
  return urn;
}

// Multipart upload: LinkedIn returns one upload URL per byte range; each part's ETag
// must be sent back, in order, to finalize.
async function uploadVideo(bytes) {
  const init = await linkedinOk("POST", "/rest/videos?action=initializeUpload", {
    initializeUploadRequest: {
      owner: LINKEDIN_AUTHOR,
      fileSizeBytes: bytes.length,
      uploadCaptions: false,
      uploadThumbnail: false,
    },
  });
  const { value } = await init.json();
  const etags = [];
  for (const part of value.uploadInstructions) {
    const res = await fetch(part.uploadUrl, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: bytes.subarray(part.firstByte, part.lastByte + 1),
    });
    if (!res.ok) throw new Error(`LinkedIn video part upload failed: ${res.status} ${await res.text()}`);
    etags.push(res.headers.get("etag"));
  }
  await linkedinOk("POST", "/rest/videos?action=finalizeUpload", {
    finalizeUploadRequest: { video: value.video, uploadToken: value.uploadToken ?? "", uploadedPartIds: etags },
  });
  await waitUntilAvailable("videos", value.video, 90);
  return value.video;
}

async function waitUntilAvailable(kind, urn, tries = 30) {
  for (let i = 0; i < tries; i++) {
    const res = await linkedin("GET", `/rest/${kind}/${encodeURIComponent(urn)}`);
    // Member apps can't always read assets back; give LinkedIn a moment and post anyway.
    if (res.status === 403) return sleep(5000);
    if (!res.ok) throw new Error(`LinkedIn status check for ${urn} -> ${res.status}: ${await res.text()}`);
    const { status } = await res.json();
    if (status === "AVAILABLE") return;
    if (status === "PROCESSING_FAILED") throw new Error(`LinkedIn failed to process ${urn}`);
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for LinkedIn to process ${urn}`);
}

async function createPost(commentary, media) {
  const res = await linkedinOk("POST", "/rest/posts", {
    author: LINKEDIN_AUTHOR,
    commentary,
    visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    ...(media && { content: { media } }),
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  });
  return res.headers.get("x-restli-id");
}

// LinkedIn's "little text" format drops everything after an unescaped reserved character.
const escapeLittle = (s) => [...s].map((ch) => (/[\\|{}@[\]()<>#*_~]/.test(ch) ? `\\${ch}` : ch)).join("");

// The suffix (poll, quote, video link) is always kept; the post text is cut to make room
// so the whole thing fits in 3,000 characters.
function toCommentary(text, suffix = "") {
  const tail = escapeLittle(suffix);
  const budget = LINKEDIN_MAX_CHARS - tail.length;
  let out = "";
  for (const ch of text.trim()) {
    const escaped = escapeLittle(ch);
    if (out.length + escaped.length > budget - 1) return `${out}…${tail}`;
    out += escaped;
  }
  return `${out}${tail}`.trim();
}

function isLowercase(caption) {
  const words = caption.replace(/https?:\/\/\S+/g, "").replace(/@\w+/g, "");
  return /[a-z]/.test(words) && words === words.toLowerCase();
}

function captionTitle(caption) {
  const firstLine = caption.trim().split("\n")[0].trim();
  if (!firstLine) return "Swipe →";
  return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;
}

// xAI if XAI_API_KEY is set, else OpenAI if OPENAI_API_KEY is set, else no AI.
function aiProvider(modelOverride) {
  if (env.XAI_API_KEY) return { url: "https://api.x.ai/v1/chat/completions", key: env.XAI_API_KEY, model: modelOverride || "grok-4.3" };
  if (env.OPENAI_API_KEY) return { url: "https://api.openai.com/v1/chat/completions", key: env.OPENAI_API_KEY, model: modelOverride || "gpt-5.4-mini" };
  return null;
}

const QUOTE_PROMPT = `You describe a quoted X post in one short line for a LinkedIn cross-post.
Rules:
- Start with the word "on" and describe what the quoted post is about, e.g. "on why slow and steady wins in building a business".
- At most 18 words. One line. No quotes, hashtags, emojis, links or @handles.
- Neutral and descriptive: never first person (no I, me, my, we), no opinions, no praise, no verdict on whether the post is right.
- If the post is sarcastic or ironic, describe its topic, not its literal claim.
Reply with the line only.`;

// One-line AI description of the quoted post, or null (no key, no text, or anything off).
// The post always goes out; without a description the quote line keeps its plain form.
async function describeQuote(t) {
  const q = t.quote;
  const provider = aiProvider(env.QUOTE_MODEL);
  if (!q?.url || !q.text?.trim() || !provider) return null;
  try {
    const res = await fetch(provider.url, {
      method: "POST",
      headers: { authorization: `Bearer ${provider.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: provider.model,
        messages: [
          { role: "system", content: QUOTE_PROMPT },
          { role: "user", content: `Quoted post by @${q.author?.screen_name ?? "unknown"}:\n${q.text.trim()}` },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    let line = (await res.json()).choices?.[0]?.message?.content?.trim() ?? "";
    line = line.replace(/^["'“”]+|["'“”.]+$/g, "").trim();
    if (!/^on\s/i.test(line) || line.includes("\n") || line.length > 160 || /\b(I|me|my|we)\b/.test(line)) {
      throw new Error(`unusable description: ${line}`);
    }
    return line.charAt(0).toLowerCase() + line.slice(1);
  } catch (err) {
    console.log(`Quote description failed (${err.message}); using the plain quote line.`);
    return null;
  }
}

async function documentTitle(caption, photos) {
  const fallback = captionTitle(caption);
  const provider = aiProvider(env.TITLE_MODEL);
  if (!provider) return fallback;

  try {
    const res = await fetch(provider.url, {
      method: "POST",
      headers: { authorization: `Bearer ${provider.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: provider.model,
        messages: [
          { role: "system", content: await readFile(TITLE_PROMPT_FILE, "utf8") },
          {
            role: "user",
            content: [
              { type: "text", text: `Original: ${caption.trim() || "(no caption)"}` },
              ...photos.map((p) => ({
                type: "image_url",
                image_url: { url: p.url.replace(/name=\w+/, "name=medium"), detail: "low" },
              })),
            ],
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const title = (await res.json()).choices?.[0]?.message?.content?.trim().replace(/^["']|["']$/g, "");
    if (!title || title.length > 80) throw new Error(`unusable title: ${title}`);
    return title;
  } catch (err) {
    console.log(`Title generation failed (${err.message}); using "${fallback}"`);
    return fallback;
  }
}

// ---------- Media ----------

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download ${url} failed: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

const isPng = (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const isJpeg = (b) => b[0] === 0xff && b[1] === 0xd8;

async function imagesToPdf(images) {
  const pdf = await PDFDocument.create();
  for (const bytes of images) {
    if (!isPng(bytes) && !isJpeg(bytes)) throw new Error("Unsupported image format (expected JPEG or PNG)");
    const img = isPng(bytes) ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
    const height = (img.height * PDF_PAGE_WIDTH) / img.width;
    pdf.addPage([PDF_PAGE_WIDTH, height]).drawImage(img, { x: 0, y: 0, width: PDF_PAGE_WIDTH, height });
  }
  return pdf.save();
}

// ---------- Cross-posting ----------

async function crosspost(t, { title } = {}) {
  // A post with a video (or GIF) carries the video; LinkedIn can't mix a video with photos.
  const picked = pickVideo(t);
  const quoteDesc = await describeQuote(t);
  if (picked) return crosspostVideo(t, picked, quoteDesc);

  const commentary = toCommentary(t.text ?? "", postSuffix(t, { quoteDesc }));
  const photos = t.media?.photos ?? [];
  const images = await Promise.all(photos.map((p) => download(p.url)));
  if (images.length > 1) {
    title ??= await documentTitle(t.text ?? "", photos);
    if (isLowercase(t.text ?? "")) title = title.toLowerCase();
  }

  if (DRY_RUN) {
    console.log(`\n[dry run] ${t.url}`);
    console.log(`  LinkedIn text (${commentary.length} chars):\n    ${commentary.replace(/\n/g, "\n    ")}`);
    if (images.length === 1) console.log(`  + single image (${photos[0].width}x${photos[0].height})`);
    if (images.length > 1) {
      await mkdir(OUT_DIR, { recursive: true });
      const file = new URL(`${t.id}.pdf`, OUT_DIR);
      await writeFile(file, await imagesToPdf(images));
      console.log(`  + PDF document "${title}" with ${images.length} pages -> ${file.pathname}`);
    }
    return;
  }

  let media;
  if (images.length === 1) {
    media = { id: await uploadAsset("images", images[0]), ...(photos[0].altText && { altText: photos[0].altText }) };
  } else if (images.length > 1) {
    media = { id: await uploadAsset("documents", await imagesToPdf(images)), title };
  }
  const postId = await createPost(commentary, media);
  console.log(`Posted ${t.url} -> https://www.linkedin.com/feed/update/${postId}`);
}

// If the video can't be moved to LinkedIn (too short, too big, processing failed),
// the post still goes out as text with a link to watch it on X.
async function crosspostVideo(t, { url, video }, quoteDesc = null) {
  if (DRY_RUN) {
    console.log(`\n[dry run] ${t.url}`);
    const commentary = toCommentary(t.text ?? "", postSuffix(t, { quoteDesc }));
    console.log(`  LinkedIn text (${commentary.length} chars):\n    ${commentary.replace(/\n/g, "\n    ")}`);
    console.log(`  + ${video.type} (${video.width}x${video.height}, ${video.duration ?? "?"}s) from ${url}`);
    return;
  }

  let media;
  try {
    media = { id: await uploadVideo(await download(url)) };
  } catch (err) {
    if (/token is invalid or expired/.test(err.message)) throw err;
    console.log(`Video upload failed (${err.message}); posting with a link to X instead.`);
  }
  const commentary = toCommentary(t.text ?? "", postSuffix(t, { videoFailed: !media, quoteDesc }));
  const postId = await createPost(commentary, media);
  console.log(`Posted ${t.url} -> https://www.linkedin.com/feed/update/${postId}`);
}

// State saved by a different account (e.g. a copied repo) is ignored.
async function loadState() {
  const state = JSON.parse(await readFile(STATE_FILE, "utf8").catch(() => "{}"));
  return state.handle === HANDLE ? state : { handle: HANDLE, lastSeenId: null, scheduled: [] };
}

async function saveState(state) {
  if (!DRY_RUN) await writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function checkConfig() {
  if (!HANDLE) throw new Error("Set X_HANDLE to your X username.");
  if (DRY_RUN) return;
  if (!LINKEDIN_TOKEN || !LINKEDIN_AUTHOR) {
    throw new Error("Missing LINKEDIN_ACCESS_TOKEN or LINKEDIN_PERSON_URN. Run `npm run auth` first.");
  }
  const expiresAt = Date.parse(env.LINKEDIN_TOKEN_EXPIRES_AT ?? "");
  const daysLeft = (expiresAt - Date.now()) / 86_400_000;
  if (daysLeft < 7) {
    const msg = `LinkedIn token expires in ${Math.max(0, Math.floor(daysLeft))} days. Run \`npm run auth\` to renew it.`;
    console.log(env.GITHUB_ACTIONS ? `::warning::${msg}` : `Warning: ${msg}`);
  }
}

async function main() {
  checkConfig();

  const tweetFlag = process.argv.indexOf("--tweet");
  if (tweetFlag !== -1) {
    const t = await fetchPost(process.argv[tweetFlag + 1]);
    return crosspost(t);
  }

  const state = await loadState();
  let posted = 0;

  // GitHub turns off scheduled workflows in a public repo after 60 days with no commits.
  // Touching state.json every 30 days keeps the schedule alive during quiet stretches.
  if (Date.now() - Date.parse(state.keepaliveAt ?? 0) > 30 * 86_400_000) {
    state.keepaliveAt = new Date().toISOString();
    await saveState(state);
  }

  // Hand-picked older posts: { "tweetId": "...", "at": "<ISO time>", "title"?: "PDF title" }
  for (const item of [...(state.scheduled ?? [])]) {
    if (posted >= MAX_POSTS_PER_RUN) break;
    if (Date.parse(item.at) > Date.now()) continue;
    await crosspost(await fetchPost(item.tweetId), item.title ? { title: item.title } : {});
    posted++;
    state.scheduled = state.scheduled.filter((s) => s !== item);
    await saveState(state);
  }

  const own = (await fetchRecentPosts())
    .filter(isOwnPost)
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  if (!own.length) return console.log("No recent posts found.");

  if (!state.lastSeenId) {
    state.lastSeenId = own.at(-1).id;
    await saveState(state);
    return console.log(`Initialized. Only posts newer than ${own.at(-1).url} will be cross-posted.`);
  }

  const fresh = own.filter((t) => BigInt(t.id) > BigInt(state.lastSeenId));
  for (const t of fresh) {
    const reason = skipReason(t);
    if (reason) {
      console.log(`Skipping ${t.url} (${reason})`);
    } else {
      if (posted >= MAX_POSTS_PER_RUN) break;
      await crosspost(t);
      posted++;
    }
    state.lastSeenId = t.id;
    await saveState(state);
  }
  if (!fresh.length) console.log("Nothing new.");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
