import { embed, embeddingDims, embeddingModel, modelDirectory } from './embed.js';

// Run at image build time: downloads the ONNX weights into the model folder so the
// container needs no network after the build. Safe to re-run; a cached model is reused.
const [vector] = await embed(['PolicyDesk warm-up: how do I reset my password and how many annual leave days do I have?']);
if (vector?.length !== embeddingDims) throw Error('Embedding warm-up failed');
console.log(`Cached ${embeddingModel} (${embeddingDims} dimensions) in ${modelDirectory}`);
