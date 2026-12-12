type ResizeDimensions = {
  width: number;
  height: number;
  maxDimension: number;
};

function createAbortError(): Error {
  return new Error('Le redimensionnement de la vidéo a été annulé.');
}

function waitForVideoMetadata(video: HTMLVideoElement, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Impossible de lire la vidéo pour la redimensionner.'));
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError());
    };
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    video.addEventListener('loadedmetadata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function resizeVideoForWeb(
  uri: string,
  sourceBlob: Blob | undefined,
  dimensions: ResizeDimensions,
  signal?: AbortSignal,
  onProgress?: (progress: number) => void,
): Promise<{ blob: Blob; mimeType: string }> {
  if (
    typeof document === 'undefined'
    || typeof MediaRecorder === 'undefined'
    || typeof MediaStream === 'undefined'
  ) {
    throw new Error('Ce navigateur ne permet pas de redimensionner les vidéos.');
  }
  if (signal?.aborted) throw createAbortError();

  const sourceUrl = sourceBlob ? URL.createObjectURL(sourceBlob) : uri;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = sourceUrl;

  let audioContext: AudioContext | undefined;
  let outputStream: MediaStream | undefined;
  let audioStream: MediaStream | undefined;
  let sourceStream: MediaStream | undefined;
  let canvasStream: MediaStream | undefined;
  let animationFrame = 0;
  try {
    const metadataLoaded = waitForVideoMetadata(video, signal);
    video.load();
    await metadataLoaded;
    if (!video.videoWidth || !video.videoHeight || !Number.isFinite(video.duration)) {
      throw new Error('Les dimensions ou la durée de la vidéo sont indisponibles.');
    }

    const canvas = document.createElement('canvas');
    canvas.width = dimensions.width;
    canvas.height = dimensions.height;
    const context = canvas.getContext('2d');
    if (!context || typeof canvas.captureStream !== 'function') {
      throw new Error('Ce navigateur ne permet pas de redimensionner les vidéos.');
    }

    canvasStream = canvas.captureStream(30);
    const AudioContextConstructor = window.AudioContext
      ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioContextConstructor) {
      audioContext = new AudioContextConstructor();
      const audioSource = audioContext.createMediaElementSource(video);
      const audioDestination = audioContext.createMediaStreamDestination();
      audioStream = audioDestination.stream;
      audioSource.connect(audioDestination);
    } else {
      const capture = (
        video as HTMLVideoElement & {
          captureStream?: () => MediaStream;
          mozCaptureStream?: () => MediaStream;
        }
      ).captureStream
        ?? (video as HTMLVideoElement & { mozCaptureStream?: () => MediaStream }).mozCaptureStream;
      if (capture) {
        const capturedStream = capture.call(video);
        sourceStream = capturedStream;
        audioStream = new MediaStream(capturedStream.getAudioTracks());
      }
    }

    const audioTracks = audioStream?.getAudioTracks() ?? [];
    const sourceAudioTrackCount = (
      video as HTMLVideoElement & { audioTracks?: { length: number } }
    ).audioTracks?.length ?? 0;
    if (sourceAudioTrackCount && audioTracks.length === 0) {
      throw new Error('Impossible de conserver le son de cette vidéo dans ce navigateur.');
    }
    outputStream = new MediaStream([
      ...canvasStream.getVideoTracks(),
      ...audioTracks,
    ]);

    const mimeCandidates = [
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    const mimeType = mimeCandidates.find((candidate) => MediaRecorder.isTypeSupported(candidate));
    if (!mimeType) {
      throw new Error('Aucun format vidéo compatible avec le redimensionnement n’est disponible.');
    }

    const recorder = new MediaRecorder(outputStream, { mimeType });
    const chunks: Blob[] = [];
    const recordedBlob = await new Promise<Blob>((resolve, reject) => {
      let abortError: Error | undefined;
      let previousProgress = -1;
      const onAbort = () => {
        abortError = createAbortError();
        if (recorder.state === 'recording' || recorder.state === 'paused') recorder.stop();
      };
      const drawFrame = () => {
        if (signal?.aborted) {
          onAbort();
          return;
        }
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          context.drawImage(video, 0, 0, dimensions.width, dimensions.height);
        }
        const progress = video.duration > 0
          ? Math.min(99, Math.floor(video.currentTime / video.duration * 100))
          : 0;
        if (progress !== previousProgress) {
          previousProgress = progress;
          onProgress?.(progress);
        }
        if (video.ended) {
          if (recorder.state === 'recording') recorder.stop();
        } else {
          animationFrame = requestAnimationFrame(drawFrame);
        }
      };

      recorder.addEventListener('dataavailable', (event) => {
        if (event.data.size) chunks.push(event.data);
      });
      recorder.addEventListener('error', () => {
        reject(new Error('La vidéo n’a pas pu être redimensionnée dans ce navigateur.'));
      }, { once: true });
      recorder.addEventListener('stop', () => {
        signal?.removeEventListener('abort', onAbort);
        if (abortError) {
          reject(abortError);
          return;
        }
        const result = new Blob(chunks, { type: recorder.mimeType || mimeType });
        if (!result.size) {
          reject(new Error('Le fichier vidéo redimensionné est vide.'));
          return;
        }
        onProgress?.(100);
        resolve(result);
      }, { once: true });
      video.addEventListener('ended', () => {
        if (recorder.state === 'recording') recorder.stop();
      }, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
      recorder.start(1000);
      void video.play().then(async () => {
        video.muted = false;
        if (audioContext?.state === 'suspended') await audioContext.resume();
        drawFrame();
      }).catch(() => {
        if (recorder.state === 'recording') recorder.stop();
        reject(new Error('Le navigateur a refusé la lecture nécessaire au redimensionnement.'));
      });
    });

    return {
      blob: recordedBlob,
      mimeType: recordedBlob.type.split(';', 1)[0] || mimeType.split(';', 1)[0],
    };
  } finally {
    if (animationFrame) cancelAnimationFrame(animationFrame);
    outputStream?.getTracks().forEach((track) => track.stop());
    sourceStream?.getTracks().forEach((track) => track.stop());
    canvasStream?.getTracks().forEach((track) => track.stop());
    audioStream?.getTracks().forEach((track) => track.stop());
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (audioContext && audioContext.state !== 'closed') await audioContext.close();
    if (sourceBlob) URL.revokeObjectURL(sourceUrl);
  }
}
