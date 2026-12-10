// Intentionally incomplete model graphs: enough to prove distinct routing,
// never submit these fixture graphs to a real inference device.
export const cases = {
  ControlNetInpaintingAliMamaApply: {1:'negative'},
  LTXVImgToVideo: {1:'negative'},
  LTXVReferenceAudio: {2:'negative'}, // slot 0 is MODEL, not CONDITIONING
  WanFunControlToVideo: {1:'negative'},
  Wan22FunControlToVideo: {1:'negative'},
  WanFunInpaintToVideo: {1:'negative'},
  Kandinsky5ImageToVideo: {1:'negative'},
};
export const node = (class_type, inputs) => ({class_type, inputs});
export function crossedConditioning(cls, slot) {
  return {
    1: node('CLIPTextEncode', {text:'unused literal'}),
    2: node('CLIPTextEncode', {text:'actual literal'}),
    3: node('FluxDisableGuidance', {conditioning:['2',0]}),
    4: node(cls, {positive:['1',0],negative:['3',0]}),
    5: node('KSampler', {positive:['4',slot]}),
    6: node('VAEDecode', {samples:['5',0]}),
    7: node('SaveImage', {images:['6',0],filename_prefix:'fresh24/conditioning'}),
  };
}
