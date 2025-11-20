require("dotenv").config();
const express = require("express");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const pLimit = require("p-limit");

const app = express();
const APIFY_TOKEN = process.env.APIFY_TOKEN;
const APIFY_ACTOR_ID = process.env.APIFY_ACTOR_ID || "thenetaji~youtube-video-downloader-advanced";
const PORT = process.env.PORT || 3000;

// =====================
// CONFIG
// =====================

const MAX_CONCURRENT_JOBS = 2;
const JOB_CLEANUP_MS = 30 * 60 * 1000;
const DELETE_RAW_FILES = true; 

// --- FPS CONTROL ---
// 0  = KEEP ORIGINAL (Best Quality). If source is 24fps, output is 24fps.
// 30 = Force 30 FPS
// 60 = Force 60 FPS
const TARGET_OUTPUT_FPS = 0; 

// --- VIDEO PRESETS ---
const TEMPLATE_WIDTH = 1080;
const VIDEO_SIDE_MARGIN = 40;
const BORDER_COLOR_HEX = "0xd40000";
const BORDER_COLOR_DRAW = "0xd40000";
const BORDER_THICKNESS = 10;
const MAX_TEXT_WIDTH = 950; 
const MAX_FONT_SIZE = 110;
const MIN_SINGLE_LINE_SIZE = 65; 
const TEXT_COLOR = "#000000";
const TEXT_GAP_ABOVE_VIDEO = 30;
const TEXT_SHADOW_COLOR = "#d40000";
const TEXT_SHADOW_X = 0;
const TEXT_SHADOW_Y = 0;
const BRAND_FONT_SIZE = 45;       
const BRAND_TEXT_X = 80;          
const BRAND_TEXT_Y = 230;          
const BRAND_TEXT_COLOR = "#000000"; 
const VIDEO_VERTICAL_SHIFT = 270;
const INNER_RADIUS = 30;
const OUTER_RADIUS = 40;

// =====================
// STATE & QUEUE
// =====================

const limit = pLimit(MAX_CONCURRENT_JOBS);
const jobs = {}; 

setInterval(() => {
  const now = Date.now();
  Object.keys(jobs).forEach(id => { if (now - jobs[id].timestamp > JOB_CLEANUP_MS) delete jobs[id]; });
}, 60000);

function createJob() {
  const id = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  jobs[id] = { id, timestamp: Date.now(), steps: { download: false, template: false, ready: false }, fileUrl: null, error: null };
  return id;
}

// --- HELPERS ---
function setJobStep(jobId, stepKey) { if (jobs[jobId]) jobs[jobId].steps[stepKey] = true; }
function setJobFile(jobId, fileUrl) { if (jobs[jobId]) jobs[jobId].fileUrl = fileUrl; }
function setJobError(jobId, message) { if (jobs[jobId]) jobs[jobId].error = message; }

app.use(express.static(path.join(__dirname, "public")));
app.use("/videos", express.static(path.join(__dirname, "videos")));
app.use("/processed", express.static(path.join(__dirname, "processed")));
app.use(express.static(path.join(__dirname, "static")));
app.use(express.json());

function getTimestamp() {
  const now = new Date();
  const pad = (n) => n.toString().padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${date}_${time}`;
}

function slugifyTitle(title) {
  if (!title || typeof title !== "string") return "video";
  return title.normalize("NFKD").replace(/[^\w\s-]/g, "").replace(/\s+/g, "").substring(0, 60) || "video";
}

function optimizeTextLayout(rawText) {
  const text = rawText.trim();
  const charCount = text.length;
  const CHAR_WIDTH_FACTOR = 0.55;
  const estimatedWidthMax = charCount * MAX_FONT_SIZE * CHAR_WIDTH_FACTOR;
  if (estimatedWidthMax <= MAX_TEXT_WIDTH) return { lines: [text], fontSize: MAX_FONT_SIZE };
  const requiredFontSize = MAX_TEXT_WIDTH / (charCount * CHAR_WIDTH_FACTOR);
  if (requiredFontSize >= MIN_SINGLE_LINE_SIZE) return { lines: [text], fontSize: Math.floor(requiredFontSize) };
  const words = text.split(" ");
  let splitIndex = Math.ceil(words.length / 2);
  let currentCount = 0;
  const totalChars = text.length;
  for(let i=0; i<words.length; i++) {
      currentCount += words[i].length;
      if (currentCount >= totalChars / 2) { splitIndex = i + 1; break; }
  }
  if (splitIndex === 0 || splitIndex === words.length) splitIndex = Math.ceil(words.length / 2);
  const line1 = words.slice(0, splitIndex).join(" ");
  const line2 = words.slice(splitIndex).join(" ");
  const longestLineChars = Math.max(line1.length, line2.length);
  let doubleLineFontSize = MAX_TEXT_WIDTH / (longestLineChars * CHAR_WIDTH_FACTOR);
  if (doubleLineFontSize > MAX_FONT_SIZE) doubleLineFontSize = MAX_FONT_SIZE;
  return { lines: [line1, line2], fontSize: Math.floor(doubleLineFontSize) };
}

// --- FORMAT SELECTION ---
function getAvailableFormats(item) {
  const adaptiveFormats = item.videoInfo?.adaptiveFormats || [];
  const videoStreams = adaptiveFormats.filter(f => f.mimeType && f.mimeType.startsWith("video/") && !f.audioQuality);
  const uniqueMap = new Map();
  videoStreams.forEach(f => {
    let height = f.height || 0;
    if (!height && f.qualityLabel) { const m = f.qualityLabel.match(/(\d+)/); if(m) height = parseInt(m[1], 10); }
    const fps = f.fps || 30;
    const key = `${height}p${fps}`;
    if (!uniqueMap.has(key) || (f.bitrate > uniqueMap.get(key).bitrate)) {
      uniqueMap.set(key, { id: key, label: `${height}p`, height: height, fps: fps, bitrate: f.bitrate });
    }
  });
  return Array.from(uniqueMap.values()).sort((a, b) => { if (b.height !== a.height) return b.height - a.height; return b.fps - a.fps; });
}

function findSpecificStream(adaptiveFormats, targetHeight, targetFps) {
  let candidates = adaptiveFormats.filter(f => f.mimeType && f.mimeType.startsWith("video/") && !f.audioQuality);
  let matches = candidates.filter(f => {
    let h = f.height || 0;
    if (!h && f.qualityLabel) { const m = f.qualityLabel.match(/(\d+)/); if(m) h = parseInt(m[1], 10); }
    const fps = f.fps || 30;
    return h === targetHeight && fps === targetFps;
  });
  if (matches.length > 0) { matches.sort((a, b) => b.bitrate - a.bitrate); return matches[0]; }
  return null;
}

function pickBestAudioFormat(adaptiveFormats) {
  let candidates = adaptiveFormats.filter(f => f.mimeType && f.mimeType.startsWith("audio/"));
  candidates.sort((a, b) => b.bitrate - a.bitrate);
  return candidates[0];
}

async function fetchApifyData(videoUrl) {
  if (!APIFY_TOKEN) throw new Error("APIFY_TOKEN missing in .env");
  console.log("Fetching Apify data for:", videoUrl);
  const response = await axios.post(
    `https://api.apify.com/v2/acts/${APIFY_ACTOR_ID}/run-sync-get-dataset-items?token=${APIFY_TOKEN}`,
    { urls: [{ url: videoUrl }], location: "US" },
    { headers: { "Content-Type": "application/json" } }
  );
  const items = response.data;
  if (!Array.isArray(items) || !items.length) throw new Error("No items returned from Apify");
  const item = items[0];
  let extractedTitle = "video";
  if (item.title) extractedTitle = item.title;
  else if (item.videoInfo && item.videoInfo.title) extractedTitle = item.videoInfo.title;
  else if (item.videoInfo && item.videoInfo.videoDetails && item.videoInfo.videoDetails.title) extractedTitle = item.videoInfo.videoDetails.title;
  else if (item.meta && item.meta.title) extractedTitle = item.meta.title;
  item.title = extractedTitle; 
  return item;
}

// --- DOWNLOAD & PROCESS ---
async function downloadFile(url, filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const response = await axios.get(url, { responseType: "stream" });
  await new Promise((resolve, reject) => {
    const stream = response.data.pipe(fs.createWriteStream(filePath));
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
  return filePath;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const ff = spawn("ffmpeg", args);
    ff.stderr.on("data", (data) => { console.log(data.toString()); });
    ff.on("close", (code) => { if (code === 0) resolve(); else reject(new Error("ffmpeg exited code " + code)); });
  });
}

async function processWithTemplateSinglePass(videoPath, audioPath, title, caption, brandName) {
  const processedDir = path.join(__dirname, "processed");
  if (!fs.existsSync(processedDir)) fs.mkdirSync(processedDir, { recursive: true });
  
  const safeTitle = slugifyTitle(title);
  const timeStr = getTimestamp();
  const outputFileName = `ArchiveAds_${safeTitle}_${timeStr}.mp4`;
  const outputPath = path.join(processedDir, outputFileName);
  
  const templatePath = path.join(__dirname, "assets", "template.jpg");
  const fontPath = path.join(__dirname, "static", "Figtree-SemiBold.ttf");
  const escapedFontPath = fontPath.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/ /g, "\\ ");

  const { lines, fontSize } = optimizeTextLayout(caption || "");
  const safeBrand = (brandName || "").trim().replace(/'/g, "’").replace(/:/g, "\\:");
  const videoWidth = TEMPLATE_WIDTH - 2 * VIDEO_SIDE_MARGIN;
  const padHeight = 250; 
  const makeRoundMask = (r) => `geq=lum='p(X,Y)':a='if(gt(abs(W/2-X),W/2-${r})*gt(abs(H/2-Y),H/2-${r})*gt(hypot(abs(W/2-X)-(W/2-${r}),abs(H/2-Y)-(H/2-${r})),${r}),0,255)'`;

  // === FPS LOGIC ===
  // If TARGET > 0, force it in the scale filter. Else, let ffmpeg decide (source fps)
  const fpsFilter = TARGET_OUTPUT_FPS > 0 ? `,fps=${TARGET_OUTPUT_FPS}` : "";

  let filterParts = [
    `[0:v]scale=${TEMPLATE_WIDTH}:-2[bg]`,
    // ADDED ${fpsFilter} here conditionally
    `[1:v]scale=${videoWidth}:-2:flags=lanczos${fpsFilter},format=rgba,split[v_main][v_border_ref]`,
    `[v_main]format=yuva420p,${makeRoundMask(INNER_RADIUS)}[v_rounded]`,
    `[v_border_ref]pad=w=iw+${BORDER_THICKNESS*2}:h=ih+${BORDER_THICKNESS*2}:x=${BORDER_THICKNESS}:y=${BORDER_THICKNESS}:color=${BORDER_COLOR_HEX},` +
    `drawbox=t=fill:c=${BORDER_COLOR_DRAW},` +
    `format=yuva420p,${makeRoundMask(OUTER_RADIUS)}[b_rounded]`,
    `[b_rounded][v_rounded]overlay=x=${BORDER_THICKNESS}:y=${BORDER_THICKNESS}[sandwich]`,
    `[sandwich]pad=w=iw:h=ih+${padHeight}:x=0:y=${padHeight}:color=0x00000000[v_padded]`
  ];

  let lastLabel = "[v_padded]";
  lines.forEach((line, index) => {
      const lineSpacing = fontSize * 1.2;
      const offsetFromBottom = (lines.length - 1 - index) * lineSpacing;
      const yPos = `${padHeight}-${TEXT_GAP_ABOVE_VIDEO}-${fontSize}-${offsetFromBottom}`;
      const nextLabel = `[txt${index}]`;
      const safeLine = line.replace(/'/g, "’").replace(/:/g, "\\:");
      filterParts.push(`${lastLabel}drawtext=fontfile='${escapedFontPath}':text='${safeLine}':x=(w-text_w)/2:y=${yPos}:fontsize=${fontSize}:fontcolor=${TEXT_COLOR}${nextLabel}`);
      lastLabel = nextLabel;
  });

  filterParts.push(`[bg][${lastLabel.replace(/[\[\]]/g, "")}]overlay=x=${VIDEO_SIDE_MARGIN}:y=(H-h)/2-${VIDEO_VERTICAL_SHIFT}[merged_video]`);

  if (safeBrand) {
    filterParts.push(`[merged_video]drawtext=fontfile='${escapedFontPath}':text='${safeBrand}':x=${BRAND_TEXT_X}:y=${BRAND_TEXT_Y}:fontsize=${BRAND_FONT_SIZE}:fontcolor=${BRAND_TEXT_COLOR}[out]`);
  } else {
    filterParts.push(`[merged_video]copy[out]`); 
  }

  const inputs = ["-loop", "1", "-i", templatePath, "-i", videoPath];
  if (audioPath) inputs.push("-i", audioPath);

  const args = [
    "-y", ...inputs,
    "-filter_complex", filterParts.join(";"),
    "-map", "[out]", "-map", audioPath ? "2:a" : "1:a",
    "-c:v", "libx264", "-preset", "medium", "-crf", "21", 
    "-c:a", "aac", "-shortest"
  ];

  // Only force output container FPS if target is set
  if (TARGET_OUTPUT_FPS > 0) {
    args.push("-r", String(TARGET_OUTPUT_FPS));
  }

  args.push(outputPath);

  console.log("Running ffmpeg...");
  await runFfmpeg(args);
  return outputPath;
}

// --- ROUTES ---

app.post("/get-info", async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ success: false, error: "URL is required" });
  try {
    const item = await fetchApifyData(url);
    const formats = getAvailableFormats(item);
    res.json({ success: true, title: item.title, thumbnail: item.thumbnailUrl, formats: formats });
  } catch (err) { 
    console.error("Get Info Error:", err);
    res.status(500).json({ success: false, error: err.message }); 
  }
});

app.post("/start", async (req, res) => {
  const { url, caption, brandName, targetHeight, targetFps } = req.body || {};
  if (!url || !targetHeight || !targetFps) return res.status(400).json({ success: false, error: "Missing inputs" });
  const jobId = createJob();
  
  limit(async () => {
    let videoPath = null, audioPath = null;
    try {
      const item = await fetchApifyData(url);
      const safeTitle = slugifyTitle(item.title);
      const timestamp = Date.now();
      
      const bestVideo = findSpecificStream(item.videoInfo.adaptiveFormats, parseInt(targetHeight), parseInt(targetFps));
      const bestAudio = pickBestAudioFormat(item.videoInfo.adaptiveFormats);
      if (!bestVideo || !bestAudio) throw new Error("Selected format not available");
      
      if (jobs[jobId]) jobs[jobId].steps.download = true;
      const videosDir = path.join(__dirname, "videos");
      if (!fs.existsSync(videosDir)) fs.mkdirSync(videosDir, { recursive: true });
      
      videoPath = path.join(videosDir, `${safeTitle}_raw_video_${timestamp}.mp4`);
      audioPath = path.join(videosDir, `${safeTitle}_raw_audio_${timestamp}.m4a`);

      await Promise.all([downloadFile(bestVideo.url, videoPath), downloadFile(bestAudio.url, audioPath)]);

      if (jobs[jobId]) jobs[jobId].steps.template = true;
      const processedPath = await processWithTemplateSinglePass(videoPath, audioPath, item.title, caption, brandName);
      const publicUrl = "/processed/" + path.basename(processedPath);
      setJobFile(jobId, publicUrl);
      setJobStep(jobId, "ready");

    } catch (err) { 
      console.error("Job Processing Error:", err);
      setJobError(jobId, err.message); 
    } finally { 
      if (DELETE_RAW_FILES) {
        if (videoPath && fs.existsSync(videoPath)) fs.unlinkSync(videoPath); 
        if (audioPath && fs.existsSync(audioPath)) fs.unlinkSync(audioPath); 
      } else {
        console.log("Keeping raw files:");
        console.log(`Video: ${videoPath}`);
        console.log(`Audio: ${audioPath}`);
      }
    }
  });
  res.json({ success: true, jobId });
});

app.get("/status/:jobId", (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs[jobId];
  if (!job) return res.status(404).json({ success: false, error: "Job not found" });
  res.json({ success: true, jobId, ...job });
});

app.listen(PORT, () => { console.log("Server running at http://localhost:" + PORT); });