import { startWorker } from "@qvac/sdk/worker"
import { llmPlugin } from "@qvac/sdk/llamacpp-completion/plugin"
import { embeddingsPlugin } from "@qvac/sdk/llamacpp-embedding/plugin"
import { imageEmbeddingPlugin } from "@qvac/sdk/ggml-image-embedding/plugin"
import { stereoDepthPlugin } from "@qvac/sdk/ggml-stereo-depth/plugin"
import { decisionPlugin } from "@qvac/sdk/llamacpp-decision/plugin"
import { rerankPlugin } from "@qvac/sdk/llamacpp-rerank/plugin"
import { whisperPlugin } from "@qvac/sdk/whispercpp-transcription/plugin"
import { parakeetPlugin } from "@qvac/sdk/parakeet-transcription/plugin"
import { bciPlugin } from "@qvac/sdk/bci-whispercpp-transcription/plugin"
import { mossTranscribePlugin } from "@qvac/sdk/moss-transcribe/plugin"
import { nmtPlugin } from "@qvac/sdk/nmtcpp-translation/plugin"
import { ttsPlugin } from "@qvac/sdk/onnx-tts/plugin"
import { ocrPlugin } from "@qvac/sdk/ggml-ocr/plugin"
import { diffusionPlugin } from "@qvac/sdk/sdcpp-generation/plugin"
import { audioGenPlugin } from "@qvac/sdk/audiogen-ggml/plugin"
import { vlaPlugin } from "@qvac/sdk/ggml-vla/plugin"
import { classificationPlugin } from "@qvac/sdk/ggml-classification/plugin"
import { objectPosePlugin } from "@qvac/sdk/ggml-object-pose/plugin"
import { instanceSegmentationPlugin } from "@qvac/sdk/ggml-instance-segmentation/plugin"
import rpcServerProvider from "@qvac/sdk/ggml-rpc-server/provider"

// Every built-in plugin. `qvac/worker/` (from `npm run bundle:qvac`) wins
// over this file when it is present, so rebundle after changing the list.
export default function start(ipc, ready) {
  return startWorker(ipc, ready, {
    plugins: [
      llmPlugin,
      embeddingsPlugin,
      imageEmbeddingPlugin,
      stereoDepthPlugin,
      decisionPlugin,
      rerankPlugin,
      whisperPlugin,
      parakeetPlugin,
      bciPlugin,
      mossTranscribePlugin,
      nmtPlugin,
      ttsPlugin,
      ocrPlugin,
      diffusionPlugin,
      audioGenPlugin,
      vlaPlugin,
      classificationPlugin,
      objectPosePlugin,
      instanceSegmentationPlugin,
    ],
    rpcServerProvider,
  })
}
