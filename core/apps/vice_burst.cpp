// vice_burst CLI: N PPM P6 (RGB) frames → PPM P6 out.
// Usage: vice_burst out.ppm scale in1.ppm in2.ppm ...
// Frame 0 is the reference; shifts are estimated + gated internally.
#include <cstdio>
#include <utility>
#include <vector>
#include "ppm.h"
#include "vice.h"

int main(int argc, char** argv) {
  if (argc < 5) {
    std::fprintf(stderr, "usage: vice_burst out.ppm scale in1.ppm in2.ppm ...\n");
    return 2;
  }
  int s = 0;
  // parse_scale permits 3 for the upscale entry; burst fusion is 2 or 4 only.
  // Reject before reading/allocating frames, not after.
  if (!vice_cli::parse_int(argv[2], s) || (s != 2 && s != 4)) {
    std::fprintf(stderr, "bad scale (burst fusion is 2 or 4)\n");
    return 2;
  }
  std::vector<std::vector<unsigned char>> ins;
  int w = 0, h = 0;
  for (int k = 3; k < argc; k++) {
    std::vector<unsigned char> px;
    int kw = 0, kh = 0;
    if (!vice_cli::read_ppm(argv[k], px, kw, kh)) {
      std::fprintf(stderr, "bad input %s\n", argv[k]);
      return 1;
    }
    if (k == 3) {
      w = kw;
      h = kh;
    } else if (kw != w || kh != h) {
      std::fprintf(stderr, "frame size mismatch\n");
      return 1;
    }
    ins.push_back(std::move(px));
  }
  std::vector<const unsigned char*> ptrs;
  for (auto& px : ins) ptrs.push_back(px.data());
  std::vector<unsigned char> out((size_t)w * s * h * s * 3);
  if (vice_upscale_burst(ptrs.data(), (int)ptrs.size(), w, h, 3, s, out.data(), nullptr) != 0) {
    std::fprintf(stderr, "engine rejected the request\n");
    return 1;
  }
  if (!vice_cli::write_ppm(argv[1], out, w * s, h * s)) {
    std::fprintf(stderr, "bad output\n");
    return 1;
  }
  std::fprintf(stderr, "residual=%.3e\n", vice_last_residual());
  return 0;
}
