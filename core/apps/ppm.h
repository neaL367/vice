#pragma once
// Minimal binary PPM (P6) I/O shared by the CLI apps.
//
// The apps are a validation bridge, not a product surface, but they are the
// native half of the wasm parity gate: a malformed header must fail cleanly
// instead of overflowing an int or allocating from a negative scale.
#include <cerrno>
#include <climits>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

namespace vice_cli {

inline bool parse_int(const std::string& tok, int& out) {
  errno = 0;
  char* end = nullptr;
  const long v = std::strtol(tok.c_str(), &end, 10);
  if (end == tok.c_str() || *end != '\0' || errno == ERANGE || v < 0 || v > INT_MAX) return false;
  out = static_cast<int>(v);
  return true;
}

inline bool read_ppm(const char* path, std::vector<unsigned char>& px, int& w, int& h) {
  FILE* f = std::fopen(path, "rb");
  if (!f) return false;
  auto next_token = [&](std::string& tok) {
    tok.clear();
    int c;
    do {
      c = std::fgetc(f);
      if (c == '#') {
        while (c != '\n' && c != EOF) c = std::fgetc(f);
      }
      if (c == EOF) return false;
    } while (c == ' ' || c == '\t' || c == '\n' || c == '\r');
    while (c != ' ' && c != '\t' && c != '\n' && c != '\r' && c != EOF) {
      tok.push_back(static_cast<char>(c));
      c = std::fgetc(f);
    }
    return true;
  };
  std::string magic, ws, hs, mx;
  bool ok = next_token(magic) && magic == "P6" && next_token(ws) && next_token(hs) &&
            next_token(mx) && parse_int(ws, w) && parse_int(hs, h) && w > 0 && h > 0;
  int maxval = 0;
  ok = ok && parse_int(mx, maxval) && maxval == 255;
  if (ok) {
    px.resize(static_cast<size_t>(w) * h * 3);
    ok = std::fread(px.data(), 1, px.size(), f) == px.size();
  }
  std::fclose(f);
  return ok;
}

inline bool write_ppm(const char* path, const std::vector<unsigned char>& px, int w, int h) {
  FILE* f = std::fopen(path, "wb");
  if (!f) return false;
  std::fprintf(f, "P6\n%d %d\n255\n", w, h);
  const bool ok = std::fwrite(px.data(), 1, px.size(), f) == px.size();
  std::fclose(f);
  return ok;
}

/** Parse a CLI scale argument, rejecting anything the entry cannot serve. */
inline bool parse_scale(const char* arg, bool allow8, int& out) {
  int v = 0;
  if (!parse_int(arg, v)) return false;
  if (v != 2 && v != 3 && v != 4 && !(allow8 && v == 8)) return false;
  out = v;
  return true;
}

}  // namespace vice_cli
