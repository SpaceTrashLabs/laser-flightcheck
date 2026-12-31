// 3x3 convolution for background.js, four pixels at a time.
//
// Images are planar floats, one channel after another. Each input plane carries a zero
// border `d` wide on every side (`d` is the dilation) and `inStride` floats per row.
// Rows are rounded up to a multiple of four, so the last few columns of an output row
// can hold leftovers that the caller skips.
//
// Build: npx -p assemblyscript@0.28 asc conv.ts -O3 --runtime stub --noAssert --enable simd --initialMemory 1 -o conv.wasm
// then paste the base64 of conv.wasm into background.js.
export function conv(
  input: usize, weights: usize, bias: usize, output: usize,
  inputs: i32, outputs: i32, w: i32, h: i32, d: i32, inStride: i32, relu: bool,
): void {
  const outBytes: usize = <usize>((w + 3) & ~3) << 2;
  const rowBytes: usize = <usize>inStride << 2;
  const planeBytes: usize = rowBytes * (h + 2 * d);
  const down: usize = rowBytes * d, side: usize = <usize>d << 2;
  const zero = f32x4.splat(0);

  for (let o = 0; o < outputs; o++) {
    const base = f32x4.splat(load<f32>(bias + (<usize>o << 2)));
    for (let y = 0; y < h; y++) {
      const out = output + (<usize>(o * h + y)) * outBytes;
      for (let x: usize = 0; x < outBytes; x += 16) v128.store(out + x, base);

      let k = weights + <usize>(o * inputs) * 36;
      let top = input + rowBytes * y;
      for (let i = 0; i < inputs; i++) {
        const k0 = v128.load32_splat(k), k1 = v128.load32_splat(k, 4), k2 = v128.load32_splat(k, 8);
        const k3 = v128.load32_splat(k, 12), k4 = v128.load32_splat(k, 16), k5 = v128.load32_splat(k, 20);
        const k6 = v128.load32_splat(k, 24), k7 = v128.load32_splat(k, 28), k8 = v128.load32_splat(k, 32);
        const mid = top + down, low = mid + down;
        for (let x: usize = 0; x < outBytes; x += 16) {
          let s = v128.load(out + x);
          s = f32x4.add(s, f32x4.mul(k0, v128.load(top + x)));
          s = f32x4.add(s, f32x4.mul(k1, v128.load(top + x + side)));
          s = f32x4.add(s, f32x4.mul(k2, v128.load(top + x + side * 2)));
          s = f32x4.add(s, f32x4.mul(k3, v128.load(mid + x)));
          s = f32x4.add(s, f32x4.mul(k4, v128.load(mid + x + side)));
          s = f32x4.add(s, f32x4.mul(k5, v128.load(mid + x + side * 2)));
          s = f32x4.add(s, f32x4.mul(k6, v128.load(low + x)));
          s = f32x4.add(s, f32x4.mul(k7, v128.load(low + x + side)));
          s = f32x4.add(s, f32x4.mul(k8, v128.load(low + x + side * 2)));
          v128.store(out + x, s);
        }
        k += 36;
        top += planeBytes;
      }
      if (relu) for (let x: usize = 0; x < outBytes; x += 16) v128.store(out + x, f32x4.max(v128.load(out + x), zero));
    }
  }
}
