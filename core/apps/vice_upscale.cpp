// vice_upscale CLI: PPM P6 (RGB) in → PPM P6 out. Usage: vice_upscale in.ppm scale out.ppm
// Validation bridge: TS harness exports PPM crops, scores C++ output PPMs.
#include <cstdio>
#include <vector>
#include "ppm.h"
#include "vice.h"

int main(int argc, char** argv) {
  if (argc != 4) {
    std::fprintf(stderr, "usage: vice_upscale in.ppm scale out.ppm\n");
    return 2;
  }
  std::vector<unsigned char> in;
  int w = 0, h = 0;
  if (!vice_cli::read_ppm(argv[1], in, w, h)) {
    std::fprintf(stderr, "bad input\n");
    return 1;
  }
  int s = 0;
  if (!vice_cli::parse_scale(argv[2], /*allow8=*/true, s)) {
    std::fprintf(stderr, "bad scale (2, 3, 4, or 8)\n");
    return 2;
  }
  std::vector<unsigned char> out((size_t)w * s * h * s * 3);
  // Scale 8 routes through hierarchical progressive staging (float64
  // intermediates, exact-sum quantization at final scale); 2/3/4 unchanged.
  int rc = (s == 8) ? vice_upscale_progressive(in.data(), w, h, 3, s, out.data())
                    : vice_upscale(in.data(), w, h, 3, s, out.data());
  if (rc != 0) {
    std::fprintf(stderr, "engine rejected the request\n");
    return 1;
  }
  if (!vice_cli::write_ppm(argv[3], out, w * s, h * s)) {
    std::fprintf(stderr, "bad output\n");
    return 1;
  }
  std::fprintf(stderr, "residual=%.3e\n", vice_last_residual());
  return 0;
}
