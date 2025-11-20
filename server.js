require("dotenv").config();
const express = require("express");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const app = express();

const APIFY_TOKEN = process.env.APIFY_TOKEN;
const APIFY_ACTOR_ID =
  process.env.APIFY_ACTOR_ID || "thenetaji~youtube-video-downloader-advanced";
const PORT = process.env.PORT || 3000;

// =====================
// CONFIG – TWEAK HERE
// =====================

const TEMPLATE_WIDTH = 1080;
const VIDEO_SIDE_MARGIN = 40;

// Border around video
const BORDER_COLOR_HEX = "0xd40000"; // ffmpeg-safe
const BORDER_COLOR_DRAW = "0xd40000";
const BORDER_THICKNESS = 10;

// CAPTION CONFIG
const MAX_TEXT_WIDTH = 950;
const MAX_FONT_SIZE = 110;
const MIN_SINGLE_LINE_SIZE = 65;

// Use ffmpeg-safe colors (no #)
const TEXT_COLOR = "0x000000";
const TEXT_SHADOW_COLOR = "0xd40000";

const TEXT_GAP_ABOVE_VIDEO = 30;
const TEXT_SHADOW_X = 0;
const TEXT_SHADOW_Y = 0;

// BRAND NAME CONFIG
const BRAND_FONT_SIZE = 45;
const BRAND_TEXT_X = 80;
const BRAND_TEXT_Y = 230;
const BRAND_TEXT_COLOR = "0x000000";

const VIDEO_VERTICAL_SHIFT = 270;

const INNER_RADIUS = 30;
const OUTER_RADIUS = 40;

const OUTPUT_FPS = 60;

// =====================
// WRITE LOCATION
// =====================
// On Vercel, /var/task is read-only. Only /tmp is writable.
// Locally / Render we can write inside the project folder.

const BASE_WRITE_DIR = process.env.VERCEL
  ? "/tmp/archive-ads"
  : __dirname;

function getWriteDir(subfolder) {
  return path.join(BASE_WRITE_DIR, subfolder);
}

// =====================
// JOB STATE
// =====================

const jobs = {};

function createJob() {
  const id =
    Date.now().toString(36) +
    "-" +
    Math.random().toString(36).slice(2, 8);
  jobs[id] = {
    steps: {
      hd: false,
      audio: false,
      merge: false,
      template: false,
      ready: false,
    },
    fileUrl: null,
    error: null,
  };
  return id;
}

function setJobStep(jobId, stepKey) {
  if (jobs[jobId] && jobs[jobId].steps && stepKey in jobs[jobId].steps) {
    jobs[jobId].steps[stepKey] = true;
  }
}

function setJobFile(jobId, fileUrl) {
  if (jobs[jobId]) {
    jobs[jobId].fileUrl = fileUrl;
  }
}

function setJobError(jobId, message) {
  if (jobs[jobId]) {
    jobs[jobId].error = message;
  }
}

// =====================
// EXPRESS MIDDLEWARE
// =====================

app.use(express.static(path.join(__dirname, "public")));
app.use(
  "/videos",
  express.static(getWriteDir("videos"))
);
app.use(
  "/processed",
  express.static(getWriteDir("processed"))
);
app.use(express.static(path.join(__dirname, "static")));
app.use(express.json());

// =====================
// HELPERS
// =====================

function slugifyTitle(title) {
  if (!title || typeof title !== "string") return "video";
  return (
    title
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .substring(0, 80) || "video"
  );
}

function optimizeTextLayout(rawText) {
  const text = (rawText || "").trim();
  if (!text) {
    return { lines: [""], fontSize: MAX_FONT_SIZE };
  }

  const charCount = text.length;
  const CHAR_WIDTH_FACTOR = 0.55;

  const estimatedWidthMax = charCount * MAX_FONT_SIZE * CHAR_WIDTH_FACTOR;

  if (estimatedWidthMax <= MAX_TEXT_WIDTH) {
    return { lines: [text], fontSize: MAX_FONT_SIZE };
  }

  const requiredFontSize =
    MAX_TEXT_WIDTH / (charCount * CHAR_WIDTH_FACTOR);
  if (requiredFontSize >= MIN_SINGLE_LINE_SIZE) {
    return { lines: [text], fontSize: Math.floor(requiredFontSize) };
  }

  const words = text.split(" ");
  let splitIndex = Math.ceil(words.length / 2);

  let currentCount = 0;
  const totalChars = text.length;
  for (let i = 0; i < words.length; i++) {
    currentCount += words[i].length;
    if (currentCount >= totalChars / 2) {
      splitIndex = i + 1;
      break;
    }
  }
  if (splitIndex === 0 || splitIndex === words.length)
    splitIndex = Math.ceil(words.length / 2);

  const line1 = words.slice(0, splitIndex).join(" ");
  const line2 = words.slice(splitIndex).join(" ");

  const longestLineChars = Math.max(line1.length, line2.length);
  let doubleLineFontSize =
    MAX_TEXT_WIDTH / (longestLineChars * CHAR_WIDTH_FACTOR);
  if (doubleLineFontSize > MAX_FONT_SIZE)
    doubleLineFontSize = MAX_FONT_SIZE;

  return {
    lines: [line1, line2],
    fontSize: Math.floor(doubleLineFontSize),
  };
}

function pickBestFormat(allFormats, maxHeight = 4320) {
  if (!allFormats || !allFormats.length) return null;
  let candidates = allFormats.filter(
    (f) => f.mimeType && f.mimeType.startsWith("video/")
  );
  candidates = candidates
    .map((f) => {
      let height = f.height || 0;
      if (!height && f.qualityLabel) {
        const match = f.qualityLabel.match(/(\d+)/);
        if (match) height = parseInt(match[1], 10);
      }
      return { ...f, _height: height || 0 };
    })
    .filter((f) => f._height === 0 || f._height <= maxHeight);

  if (!candidates.length) return null;
  let mp4Candidates = candidates.filter(
    (f) => f.mimeType && f.mimeType.includes("video/mp4")
  );
  if (!mp4Candidates.length) mp4Candidates = candidates;

  mp4Candidates.sort((a, b) => {
    if (a._height !== b._height) return b._height - a._height;
    return (b.bitrate || 0) - (a.bitrate || 0);
  });
  return mp4Candidates[0];
}

// Smart-score (resolution * fps) for video-only
function pickBestVideoOnlyFormat(adaptiveFormats) {
  if (!adaptiveFormats || !adaptiveFormats.length) return null;

  let candidates = adaptiveFormats.filter((f) => {
    return (
      f.mimeType &&
      f.mimeType.startsWith("video/") &&
      !f.audioQuality &&
      !f.audioChannels
    );
  });

  if (!candidates.length) return null;

  candidates = candidates.map((f) => {
    let height = f.height || 0;
    if (!height && f.qualityLabel) {
      const match = f.qualityLabel.match(/(\d+)/);
      if (match) height = parseInt(match[1], 10);
    }
    return { ...f, _height: height || 0 };
  });

  candidates.sort((a, b) => {
    const fpsA = a.fps || 30;
    const fpsB = b.fps || 30;
    const heightA = a._height || 0;
    const heightB = b._height || 0;
    const scoreA = heightA * fpsA;
    const scoreB = heightB * fpsB;

    if (scoreB !== scoreA) return scoreB - scoreA;
    return (b.bitrate || 0) - (a.bitrate || 0);
  });

  return candidates[0];
}

function pickBestAudioFormat(adaptiveFormats) {
  if (!adaptiveFormats || !adaptiveFormats.length) return null;
  let candidates = adaptiveFormats.filter((f) => {
    return f.mimeType && f.mimeType.startsWith("audio/");
  });
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    return (b.bitrate || 0) - (a.bitrate || 0);
  });
  return candidates[0];
}

async function downloadFile(url, filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const response = await axios.get(url, { responseType: "stream" });
  await new Promise((resolve, reject) => {
    const stream = response.data.pipe(
      fs.createWriteStream(filePath)
    );
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
  return filePath;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", args);
    ff.stderr.on("data", (data) => {
      console.log(data.toString());
    });
    ff.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("ffmpeg exited with code " + code));
    });
  });
}

async function downloadAndMergeHighQualityStreams(info, jobId) {
  const { title, videoUrl, audioUrl, progressiveUrl } = info;

  const videosDir = getWriteDir("videos");
  if (!fs.existsSync(videosDir)) {
    fs.mkdirSync(videosDir, { recursive: true });
  }

  const safeTitle = slugifyTitle(title);
  const timestamp = Date.now();

  if (videoUrl && audioUrl) {
    const videoPath = path.join(
      videosDir,
      `${safeTitle}-video-${timestamp}.mp4`
    );
    const audioPath = path.join(
      videosDir,
      `${safeTitle}-audio-${timestamp}.m4a`
    );
    const mergedPath = path.join(
      videosDir,
      `${safeTitle}-merged-${timestamp}.mp4`
    );

    console.log("Downloading video-only stream:", videoUrl);
    await downloadFile(videoUrl, videoPath);
    setJobStep(jobId, "hd");

    console.log("Downloading audio-only stream:", audioUrl);
    await downloadFile(audioUrl, audioPath);
    setJobStep(jobId, "audio");

    console.log("Merging video+audio into:", mergedPath);
    const args = [
      "-y",
      "-i",
      videoPath,
      "-i",
      audioPath,
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-shortest",
      mergedPath,
    ];
    await runFfmpeg(args);
    setJobStep(jobId, "merge");
    return { mergedPath, videoPath, audioPath };
  }

  if (progressiveUrl) {
    const mergedPath = path.join(
      videosDir,
      `${safeTitle}-progressive-${timestamp}.mp4`
    );
    console.log("Falling back to progressive download:", progressiveUrl);
    await downloadFile(progressiveUrl, mergedPath);
    setJobStep(jobId, "hd");
    setJobStep(jobId, "audio");
    setJobStep(jobId, "merge");
    return { mergedPath, videoPath: null, audioPath: null };
  }

  throw new Error("No usable video/audio URLs found");
}

async function getBestVideoInfoFromApify(videoUrl) {
  if (!APIFY_TOKEN)
    throw new Error("APIFY_TOKEN missing in environment");

  const response = await axios.post(
    `https://api.apify.com/v2/acts/${APIFY_ACTOR_ID}/run-sync-get-dataset-items?token=${APIFY_TOKEN}`,
    { urls: [{ url: videoUrl }], location: "US" },
    { headers: { "Content-Type": "application/json" } }
  );
  const items = response.data;
  if (!Array.isArray(items) || !items.length)
    throw new Error("No items returned from Apify");

  const item = items[0];
  const videoInfo = item.videoInfo || {};
  const adaptiveFormats = videoInfo.adaptiveFormats || [];

  const bestVideoOnly = pickBestVideoOnlyFormat(adaptiveFormats);
  const bestAudioOnly = pickBestAudioFormat(adaptiveFormats);
  const allForProgressiveFallback = [
    ...(videoInfo.formats || []),
    ...(videoInfo.adaptiveFormats || []),
  ];
  const bestProgressive = pickBestFormat(
    allForProgressiveFallback,
    4320
  );

  const videoTitle =
    (videoInfo.videoDetails &&
      videoInfo.videoDetails.title) ||
    videoInfo.title ||
    item.title ||
    "video";

  console.log("Chosen info:", {
    title: videoTitle,
    height: bestVideoOnly ? bestVideoOnly._height : "n/a",
    fps: bestVideoOnly ? bestVideoOnly.fps : "n/a",
  });

  return {
    title: videoTitle,
    videoUrl: bestVideoOnly && bestVideoOnly.url,
    audioUrl: bestAudioOnly && bestAudioOnly.url,
    progressiveUrl: bestProgressive && bestProgressive.url,
  };
}

async function processWithTemplate(
  inputPath,
  title,
  caption,
  brandName
) {
  const processedDir = getWriteDir("processed");
  if (!fs.existsSync(processedDir)) {
    fs.mkdirSync(processedDir, { recursive: true });
  }

  const safeTitle = slugifyTitle(title);
  const outputFileName = `${safeTitle}-processed-${Date.now()}.mp4`;
  const outputPath = path.join(processedDir, outputFileName);

  const templatePath = path.join(__dirname, "assets", "template.jpg");

  const fontPath = path.join(
    __dirname,
    "static",
    "Figtree-SemiBold.ttf"
  );
  const escapedFontPath = fontPath
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/ /g, "\\ ");

  const { lines, fontSize } = optimizeTextLayout(caption || "");
  console.log(
    `Optimized caption: ${lines.length} lines | size: ${fontSize}px`
  );

  const safeBrand = (brandName || "")
    .trim()
    .replace(/'/g, "’")
    .replace(/:/g, "\\:");

  const videoWidth = TEMPLATE_WIDTH - 2 * VIDEO_SIDE_MARGIN;
  const padHeight = 250;

  const makeRoundMask = (r) => {
    return `geq=lum='p(X,Y)':a='if(gt(abs(W/2-X),W/2-${r})*gt(abs(H/2-Y),H/2-${r})*gt(hypot(abs(W/2-X)-(W/2-${r}),abs(H/2-Y)-(H/2-${r})),${r}),0,255)'`;
  };

  let filterParts = [
    `[0:v]scale=${TEMPLATE_WIDTH}:-2[bg]`,
    `[1:v]scale=${videoWidth}:-2:flags=lanczos,fps=${OUTPUT_FPS},format=rgba,split[v_main][v_border_ref]`,
    `[v_main]format=yuva420p,${makeRoundMask(
      INNER_RADIUS
    )}[v_rounded]`,
    `[v_border_ref]pad=w=iw+${BORDER_THICKNESS * 2}:h=ih+${
      BORDER_THICKNESS * 2
    }:x=${BORDER_THICKNESS}:y=${BORDER_THICKNESS}:color=${BORDER_COLOR_HEX},` +
      `drawbox=t=fill:c=${BORDER_COLOR_DRAW},` +
      `format=yuva420p,${makeRoundMask(OUTER_RADIUS)}[b_rounded]`,
    `[b_rounded][v_rounded]overlay=x=${BORDER_THICKNESS}:y=${BORDER_THICKNESS}[sandwich]`,
    `[sandwich]pad=w=iw:h=ih+${padHeight}:x=0:y=${padHeight}:color=0x00000000[v_padded]`,
  ];

  let lastLabel = "[v_padded]";
  lines.forEach((line, index) => {
    const lineSpacing = fontSize * 1.2;
    const offsetFromBottom =
      (lines.length - 1 - index) * lineSpacing;
    const yPos = `${padHeight}-${TEXT_GAP_ABOVE_VIDEO}-${fontSize}-${offsetFromBottom}`;
    const nextLabel = `[txt${index}]`;
    const safeLine = line
      .replace(/'/g, "’")
      .replace(/:/g, "\\:");

    filterParts.push(
      `${lastLabel}drawtext=fontfile='${escapedFontPath}':` +
        `text='${safeLine}':` +
        `x=(w-text_w)/2:` +
        `y=${yPos}:` +
        `fontsize=${fontSize}:fontcolor=${TEXT_COLOR}:` +
        `shadowcolor=${TEXT_SHADOW_COLOR}:shadowx=${TEXT_SHADOW_X}:shadowy=${TEXT_SHADOW_Y}${nextLabel}`
    );
    lastLabel = nextLabel;
  });

  filterParts.push(
    `[bg][${lastLabel.replace(
      /[$begin:math:display$$end:math:display$]/g,
      ""
    )}]overlay=x=${VIDEO_SIDE_MARGIN}:y=(H-h)/2-${VIDEO_VERTICAL_SHIFT}[merged_video]`
  );

  if (safeBrand) {
    filterParts.push(
      `[merged_video]drawtext=fontfile='${escapedFontPath}':` +
        `text='${safeBrand}':` +
        `x=${BRAND_TEXT_X}:` +
        `y=${BRAND_TEXT_Y}:` +
        `fontsize=${BRAND_FONT_SIZE}:fontcolor=${BRAND_TEXT_COLOR}[out]`
    );
  } else {
    filterParts.push("[merged_video]copy[out]");
  }

  const args = [
    "-y",
    "-loop",
    "1",
    "-i",
    templatePath,
    "-i",
    inputPath,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[out]",
    "-map",
    "1:a?",
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "18",
    "-r",
    String(OUTPUT_FPS),
    "-c:a",
    "aac",
    "-shortest",
    outputPath,
  ];

  console.log("Running ffmpeg (template pipeline)...");
  console.log(args.join(" "));

  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", args);
    ff.stderr.on("data", (data) => {
      console.log(data.toString());
    });
    ff.on("close", (code) => {
      if (code === 0) resolve(outputPath);
      else
        reject(new Error("ffmpeg exited with code " + code));
    });
  });
}

async function runJob(jobId, url, caption, brandName) {
  try {
    const info = await getBestVideoInfoFromApify(url);
    const { mergedPath } =
      await downloadAndMergeHighQualityStreams(info, jobId);

    setJobStep(jobId, "template");

    const processedPath = await processWithTemplate(
      mergedPath,
      info.title,
      caption,
      brandName
    );
    const publicUrl =
      "/processed/" + path.basename(processedPath);

    setJobFile(jobId, publicUrl);
    setJobStep(jobId, "ready");
  } catch (err) {
    console.error("Job error:", err);
    setJobError(jobId, err.message || "Unknown error");
  }
}

app.post("/start", async (req, res) => {
  const { url, caption, brandName } = req.body || {};
  if (!url) {
    return res.status(400).json({
      success: false,
      error: "URL is required",
    });
  }

  const jobId = createJob();

  (async () => {
    await runJob(jobId, url, caption || "", brandName || "");
  })().catch((err) => {
    console.error("Background job crashed:", err);
    setJobError(jobId, err.message || "Unknown error");
  });

  res.json({ success: true, jobId });
});

app.get("/status/:jobId", (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs[jobId];
  if (!job) {
    return res
      .status(404)
      .json({ success: false, error: "Job not found" });
  }
  res.json({ success: true, jobId, ...job });
});

app.post("/download", async (req, res) => {
  return res.status(400).json({
    success: false,
    error:
      "Use /start and /status/:jobId with the new progress UI.",
  });
});

app.listen(PORT, () => {
  console.log(
    "Server running at http://localhost:" + PORT
  );
});
