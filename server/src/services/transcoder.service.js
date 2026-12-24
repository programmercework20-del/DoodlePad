import { TranscoderServiceClient } from '@google-cloud/video-transcoder';
import { getCdnBaseUrl } from './gcsService.js';

const transcoderClient = new TranscoderServiceClient();

const RAW_BUCKET_NAME = process.env.GCP_BUCKET_NAME || 'doodlepad-media-staging';
const HLS_BUCKET_NAME = process.env.GCP_BUCKET_NAME || 'doodlepad-media-staging';
const projectId = 'project-7531567b-e7c3-4c4e-8fe';
const location = 'asia-south1';
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function validateInputs(rawFileName, postUniqueId, orientation, fileType) {
  if (!rawFileName || typeof rawFileName !== 'string' || rawFileName.trim() === '') {
    throw new Error('Invalid rawFileName');
  }
  if (!postUniqueId || !/^[a-zA-Z0-9_-]{10,}$/.test(postUniqueId)) {
    throw new Error('Invalid postUniqueId');
  }
  if (fileType === 'video' && !['portrait', 'landscape'].includes(orientation)) {
    throw new Error(`Invalid orientation for video: ${orientation}`);
  }
}

function buildTranscoderJob(rawFileName, postUniqueId, normalizedOrientation, fileType, dimensions) {
  const inputUri = `gs://${RAW_BUCKET_NAME}/${rawFileName}`;
  const folderPrefix = fileType === 'audio' ? 'post_audios_hls' : 'post_videos_hls';
  const outputUri = `gs://${HLS_BUCKET_NAME}/${folderPrefix}/${postUniqueId}/`;
  const isPortrait = normalizedOrientation === 'portrait';

  const audioStreamConfig = {
    key: 'audio-stream0',
    audioStream: { codec: 'aac', bitrateBps: 128000, channelCount: 2, sampleRateHertz: 44100 }
  };

  const audioMuxStream = {
    key: 'hls-audio',
    container: 'fmp4',
    elementaryStreams: ['audio-stream0'],
    segmentSettings: { segmentDuration: { seconds: 2, nanos: 0 } }
  };

  let elementaryStreams = [audioStreamConfig];
  let muxStreams = [audioMuxStream];
  let manifestMuxStreams = ['hls-audio'];

  if (fileType === 'video') {
    let dimensionConfig;
    if (dimensions && dimensions.widthPixels && dimensions.heightPixels) {
      dimensionConfig = {
        widthPixels: dimensions.widthPixels,
        heightPixels: dimensions.heightPixels
      };
    } else {
      dimensionConfig = isPortrait ? { widthPixels: 720 } : { heightPixels: 720 };
    }

    const videoStreamConfig = {
      key: 'video-stream0',
      videoStream: {
        h264: {
          ...dimensionConfig,
          bitrateBps: 2500000,
          frameRate: 30,
          allowOpenGop: false,
          gopDuration: { seconds: 1, nanos: 0 },
          vbvSizeBits: 2500000,
          vbvFullnessBits: 2250000,
          entropyCoder: 'cabac',
          bPyramid: false,
          bFrameCount: 3,
          aqStrength: 1,
          profile: 'high',
        }
      }
    };

    const videoMuxStream = {
      key: 'hls-video',
      container: 'fmp4',
      elementaryStreams: ['video-stream0'],
      segmentSettings: { segmentDuration: { seconds: 2, nanos: 0 } }
    };

    elementaryStreams.unshift(videoStreamConfig);
    muxStreams.unshift(videoMuxStream);
    manifestMuxStreams.push('hls-video');
  }

  return {
    folderPrefix,
    job: {
      inputUri,
      outputUri,
      config: {
        inputs: [{ key: 'input0', uri: inputUri }],
        editList: [{ key: 'atom0', inputs: ['input0'], startTimeOffset: { seconds: 0, nanos: 0 } }],
        elementaryStreams,
        muxStreams,
        manifests: [
          { fileName: 'master.m3u8', type: 'HLS', muxStreams: manifestMuxStreams }
        ]
      }
    }
  };
}

async function createTranscoderJobWithRetry(
  rawFileName,
  postUniqueId,
  orientation = 'portrait',
  retries = 3,
  fileType = 'video',
  dimensions = null
) {
  const normalizedOrientation = typeof orientation === 'string' ? orientation.toLowerCase().trim() : 'portrait';

  try {
    validateInputs(rawFileName, postUniqueId, normalizedOrientation, fileType);
  } catch (error) {
    console.error('❌ Validation Error:', error.message);
    return null;
  }

  const parent = transcoderClient.locationPath(projectId, location);
  const { folderPrefix, job } = buildTranscoderJob(
    rawFileName,
    postUniqueId,
    normalizedOrientation,
    fileType,
    dimensions
  );

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      console.log(
        `🚀 [Attempt ${attempt}/${retries}] Transcoding ${fileType.toUpperCase()} (${normalizedOrientation.toUpperCase()}) ` +
        `${dimensions ? `[${dimensions.widthPixels}x${dimensions.heightPixels}]` : '[Auto-AR]'} ${rawFileName} → 2-sec fMP4 HLS...`
      );

      const [response] = await transcoderClient.createJob({ parent, job });
      console.log(`✅ GCP Transcoder Job Queued: ${response.name} [${normalizedOrientation}]`);

      const finalHlsUrl = `${getCdnBaseUrl()}/${folderPrefix}/${postUniqueId}/master.m3u8`;
      return {
        jobName: response.name,
        hlsUrl: finalHlsUrl,
        hlsPrefix: `${folderPrefix}/${postUniqueId}/`,
      };
    } catch (error) {
      console.error(`❌ Attempt ${attempt}/${retries} Failed: ${error.message}`);

      if (attempt < retries) {
        const delay = attempt * 2000;
        console.log(`⏳ Retrying in ${delay / 1000}s...`);
        await sleep(delay);
      } else {
        console.error('❌ All retry attempts exhausted');
        return null;
      }
    }
  }
  return null;
}

export async function waitForTranscoderJob(jobName, { pollIntervalMs = 3000, maxWaitMs = 300000 } = {}) {
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);
    try {
      const [jobStatus] = await transcoderClient.getJob({ name: jobName });
      const state = String(jobStatus?.state || '').toUpperCase();

      if (state === 'SUCCEEDED') {
        return { succeeded: true, state };
      }
      if (state === 'FAILED') {
        console.error(`❌ Transcoder Job FAILED (${jobName}):`, jobStatus?.error?.message || 'Unknown error');
        return { succeeded: false, state, error: jobStatus?.error?.message };
      }
    } catch (pollErr) {
      console.warn(`⚠️ Transcoder poll warning (${jobName}): ${pollErr.message}`);
    }
  }

  console.error(`⏱️ Transcoder Job timed out waiting for completion: ${jobName}`);
  return { succeeded: false, state: 'TIMEOUT' };
}

// Backward-compatible export (queues job and returns URL immediately)
export async function startHlsConversion(
  rawFileName,
  postUniqueId,
  orientation = 'portrait',
  retries = 3,
  fileType = 'video',
  dimensions = null
) {
  const created = await createTranscoderJobWithRetry(
    rawFileName,
    postUniqueId,
    orientation,
    retries,
    fileType,
    dimensions
  );
  if (!created) return null;
  console.log(`🎵 Stream URL: ${created.hlsUrl}`);
  return created.hlsUrl;
}

// Race-condition-safe export: waits until GCP Transcoder SUCCEEDED before returning HLS URL
export async function startHlsConversionAndWait(
  rawFileName,
  postUniqueId,
  orientation = 'portrait',
  retries = 3,
  fileType = 'video',
  dimensions = null
) {
  const created = await createTranscoderJobWithRetry(
    rawFileName,
    postUniqueId,
    orientation,
    retries,
    fileType,
    dimensions
  );
  if (!created) return null;

  const result = await waitForTranscoderJob(created.jobName);
  if (!result.succeeded) {
    return null;
  }

  console.log(`🎬 HLS Ready & Verified (${created.jobName}): ${created.hlsUrl}`);
  return created;
}