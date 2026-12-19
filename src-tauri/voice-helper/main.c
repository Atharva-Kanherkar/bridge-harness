// Bridge's isolated, persistent-warm native Metal speech helper.
//
// Loads the explicitly installed, checksum-pinned transcribe.cpp runtime
// (libtranscribe.dylib + ggml-metal) at run time via dlopen/dlsym, keeps one
// model warm across multiple dictation takes, and speaks a bounded binary
// protocol over stdin/stdout. Never opens a microphone, network connection,
// credential store, or log file. Killing the process releases all allocations.

// -std=c11 hides POSIX on glibc; clock_gettime and CLOCK_MONOTONIC need this.
#if defined(__linux__) && !defined(_DEFAULT_SOURCE)
#define _DEFAULT_SOURCE 1
#endif

#include <dlfcn.h>
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "transcribe.h"
#include "transcribe/parakeet.h"

typedef struct {
  void (*log_set)(transcribe_log_callback, void *);
  transcribe_status (*init_backends)(const char *);
  void (*model_load_params_init)(struct transcribe_model_load_params *);
  transcribe_status (*model_load_file)(const char *,
                                       const struct transcribe_model_load_params *,
                                       struct transcribe_model **);
  void (*model_free)(struct transcribe_model *);
  void (*capabilities_init)(struct transcribe_capabilities *);
  transcribe_status (*model_get_capabilities)(const struct transcribe_model *,
                                              struct transcribe_capabilities *);
  bool (*model_accepts_ext_kind)(const struct transcribe_model *,
                                 transcribe_ext_slot, uint32_t);
  void (*session_params_init)(struct transcribe_session_params *);
  transcribe_status (*session_init)(struct transcribe_model *,
                                    const struct transcribe_session_params *,
                                    struct transcribe_session **);
  void (*session_free)(struct transcribe_session *);
  void (*run_params_init)(struct transcribe_run_params *);
  transcribe_status (*run)(struct transcribe_session *, const float *, int,
                           const struct transcribe_run_params *);
  const char *(*full_text)(const struct transcribe_session *);
  void (*stream_params_init)(struct transcribe_stream_params *);
  void (*stream_update_init)(struct transcribe_stream_update *);
  void (*stream_text_init)(struct transcribe_stream_text *);
  transcribe_status (*stream_begin)(struct transcribe_session *,
                                    const struct transcribe_run_params *,
                                    const struct transcribe_stream_params *);
  transcribe_status (*stream_feed)(struct transcribe_session *, const float *,
                                   int, struct transcribe_stream_update *);
  transcribe_status (*stream_finalize)(struct transcribe_session *,
                                       struct transcribe_stream_update *);
  transcribe_status (*stream_reset)(struct transcribe_session *);
  transcribe_status (*stream_get_text)(const struct transcribe_session *,
                                       struct transcribe_stream_text *);
  void (*parakeet_buffered_stream_ext_init)(
      struct transcribe_parakeet_buffered_stream_ext *);
} TranscribeApi;

enum {
  COMMAND_APPEND = 1,
  COMMAND_FINISH = 2,
  COMMAND_CANCEL = 3,
  COMMAND_START = 4,
  COMMAND_SHUTDOWN = 5,
  RESPONSE_READY = 0x80,
  RESPONSE_PARTIAL = 0x81,
  RESPONSE_FINAL = 0x82,
  RESPONSE_CLOSED = 0x83,
  RESPONSE_STREAM_STARTED = 0x84,
  RESPONSE_ACK = 0x85,
  RESPONSE_ERROR = 0xff,
  MAX_AUDIO_BYTES = 64 * 1024,
  MAX_TEXT_BYTES = 64 * 1024,
  MAX_LANG_BYTES = 32,
  // 130 seconds at 16 kHz mono float32 (just above the 120s session cap).
  MAX_OFFLINE_SAMPLES = 16000 * 130,
  // Trigger live partial decodes on offline models starting at 500 ms of audio,
  // backing off up to 2000 ms (4000 ms on heavy models) instead of stopping.
  OFFLINE_PARTIAL_STRIDE_SAMPLES = 8000,
  OFFLINE_PARTIAL_MAX_STRIDE_SAMPLES = 32000,
  OFFLINE_PARTIAL_SLOW_STRIDE_SAMPLES = 64000,
  // Back off partial stride when an offline decode exceeds 220 ms.
  OFFLINE_PARTIAL_MAX_MS = 220,
};

static size_t next_offline_partial_stride(size_t current_stride,
                                          double elapsed_ms) {
  if (elapsed_ms <= OFFLINE_PARTIAL_MAX_MS) {
    return current_stride;
  }
  size_t cap = elapsed_ms > OFFLINE_PARTIAL_MAX_MS * 2.0
                   ? OFFLINE_PARTIAL_SLOW_STRIDE_SAMPLES
                   : OFFLINE_PARTIAL_MAX_STRIDE_SAMPLES;
  size_t doubled = current_stride * 2;
  return doubled > cap ? cap : doubled;
}

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000.0 + ts.tv_nsec / 1000000.0;
}

static void silent_log(transcribe_log_level level, const char *msg, void *ud) {
  (void)level;
  (void)msg;
  (void)ud;
}

static int write_all(const void *bytes, size_t length) {
  const unsigned char *cursor = bytes;
  while (length > 0) {
    size_t written = fwrite(cursor, 1, length, stdout);
    if (written == 0) return 0;
    cursor += written;
    length -= written;
  }
  return 1;
}

static int read_all(void *bytes, size_t length) {
  unsigned char *cursor = bytes;
  while (length > 0) {
    size_t count = fread(cursor, 1, length, stdin);
    if (count == 0) return 0;
    cursor += count;
    length -= count;
  }
  return 1;
}

static int write_frame(uint8_t kind, const char *payload, uint32_t length) {
  unsigned char header[5] = {kind, (unsigned char)(length & 0xff),
                             (unsigned char)((length >> 8) & 0xff),
                             (unsigned char)((length >> 16) & 0xff),
                             (unsigned char)((length >> 24) & 0xff)};
  if (!write_all(header, sizeof header) ||
      (length > 0 && !write_all(payload, length))) {
    return 0;
  }
  return fflush(stdout) == 0;
}

static int fail(const char *code) {
  size_t length = strlen(code);
  if (length > MAX_TEXT_BYTES) length = MAX_TEXT_BYTES;
  (void)write_frame(RESPONSE_ERROR, code, (uint32_t)length);
  return 1;
}

static int path_join(char *out, size_t size, const char *root,
                     const char *suffix) {
  int n = snprintf(out, size, "%s/%s", root, suffix);
  return n >= 0 && (size_t)n < size;
}

static size_t bounded_length(const char *text, size_t limit) {
  if (!text) return 0;
  size_t length = 0;
  while (length <= limit && text[length]) ++length;
  return length;
}

static int load_symbol(void *library, const char *name, void *target,
                       size_t target_size) {
  void *symbol = dlsym(library, name);
  if (!symbol || target_size != sizeof symbol) return 0;
  memcpy(target, &symbol, sizeof symbol);
  return 1;
}

#define LOAD(api, library, field, symbol)                                      \
  load_symbol((library), (symbol), &(api).field, sizeof((api).field))

static int load_api(void *library, TranscribeApi *api) {
  memset(api, 0, sizeof *api);
  int ok =
      LOAD(*api, library, log_set, "transcribe_log_set") &&
      LOAD(*api, library, init_backends, "transcribe_init_backends") &&
      LOAD(*api, library, model_load_params_init,
           "transcribe_model_load_params_init") &&
      LOAD(*api, library, model_load_file, "transcribe_model_load_file") &&
      LOAD(*api, library, model_free, "transcribe_model_free") &&
      LOAD(*api, library, capabilities_init, "transcribe_capabilities_init") &&
      LOAD(*api, library, model_get_capabilities,
           "transcribe_model_get_capabilities") &&
      LOAD(*api, library, model_accepts_ext_kind,
           "transcribe_model_accepts_ext_kind") &&
      LOAD(*api, library, session_params_init,
           "transcribe_session_params_init") &&
      LOAD(*api, library, session_init, "transcribe_session_init") &&
      LOAD(*api, library, session_free, "transcribe_session_free") &&
      LOAD(*api, library, run_params_init, "transcribe_run_params_init") &&
      LOAD(*api, library, run, "transcribe_run") &&
      LOAD(*api, library, full_text, "transcribe_full_text") &&
      LOAD(*api, library, stream_params_init, "transcribe_stream_params_init") &&
      LOAD(*api, library, stream_update_init, "transcribe_stream_update_init") &&
      LOAD(*api, library, stream_text_init, "transcribe_stream_text_init") &&
      LOAD(*api, library, stream_begin, "transcribe_stream_begin") &&
      LOAD(*api, library, stream_feed, "transcribe_stream_feed") &&
      LOAD(*api, library, stream_finalize, "transcribe_stream_finalize") &&
      LOAD(*api, library, stream_reset, "transcribe_stream_reset") &&
      LOAD(*api, library, stream_get_text, "transcribe_stream_get_text");
  // Optional family extension initializer (present in 0.6.0+).
  (void)LOAD(*api, library, parakeet_buffered_stream_ext_init,
             "transcribe_parakeet_buffered_stream_ext_init");
  return ok;
}

static int emit_text(const char *text, uint8_t kind) {
  const char *s = text ? text : "";
  size_t length = bounded_length(s, MAX_TEXT_BYTES);
  if (length > MAX_TEXT_BYTES) return 0;
  return write_frame(kind, s, (uint32_t)length);
}

static const char *trim_leading_space(const char *s) {
  if (!s) return "";
  while (*s == ' ' || *s == '\t' || *s == '\n' || *s == '\r') ++s;
  return s;
}

int main(int argc, char **argv) {
  if (argc < 3 || argc > 5) {
    fprintf(stderr,
            "usage: bridge-voice-helper RUNTIME_DIR MODEL_FILE [THREADS]\n");
    return 2;
  }

  int threads = 4;
  if (argc >= 4) {
    char *end = NULL;
    long parsed = strtol(argv[3], &end, 10);
    if (argv[3][0] && (!end || !*end) && parsed >= 1 && parsed <= 16) {
      threads = (int)parsed;
    }
  }

  char library_path[4096];
  if (!path_join(library_path, sizeof library_path, argv[1],
                 "libtranscribe.dylib")) {
    return fail("path_too_long");
  }

  void *library = dlopen(library_path, RTLD_NOW | RTLD_LOCAL);
  if (!library) return fail("runtime_unavailable");

  TranscribeApi api;
  if (!load_api(library, &api)) {
    dlclose(library);
    return fail("runtime_incompatible");
  }

  api.log_set(silent_log, NULL);
  if (api.init_backends(argv[1]) != TRANSCRIBE_OK) {
    dlclose(library);
    return fail("backend_init_failed");
  }

  struct transcribe_model_load_params lp;
  api.model_load_params_init(&lp);
  struct transcribe_model *model = NULL;
  if (api.model_load_file(argv[2], &lp, &model) != TRANSCRIBE_OK || !model) {
    dlclose(library);
    return fail("model_load_failed");
  }

  struct transcribe_capabilities caps;
  api.capabilities_init(&caps);
  bool supports_streaming = false;
  if (api.model_get_capabilities(model, &caps) == TRANSCRIBE_OK) {
    supports_streaming = caps.supports_streaming;
  }

  struct transcribe_session_params sp;
  api.session_params_init(&sp);
  sp.n_threads = threads;
  struct transcribe_session *session = NULL;
  if (api.session_init(model, &sp, &session) != TRANSCRIBE_OK || !session) {
    api.model_free(model);
    dlclose(library);
    return fail("session_init_failed");
  }

  // Preallocated scratch buffers: zero malloc/free per audio chunk.
  unsigned char *raw_buf = malloc(MAX_AUDIO_BYTES);
  float *float_buf = malloc((MAX_AUDIO_BYTES / 2) * sizeof(float));
  float *offline_pcm = NULL;
  size_t offline_cap = 0;
  size_t offline_len = 0;
  size_t last_partial_samples = 0;
  size_t offline_partial_stride = OFFLINE_PARTIAL_STRIDE_SAMPLES;
  char last_partial_text[MAX_TEXT_BYTES + 1];
  last_partial_text[0] = '\0';

  if (!raw_buf || !float_buf) {
    free(raw_buf);
    free(float_buf);
    api.session_free(session);
    api.model_free(model);
    dlclose(library);
    return fail("oom");
  }

  // Pre-compile Metal compute pipelines on a tiny 160 ms silent buffer so the
  // user's very first dictation take has zero shader-compilation stall.
  {
    static const float warmup_pcm[2560] = {0};
    struct transcribe_run_params wrp;
    api.run_params_init(&wrp);
    wrp.timestamps = TRANSCRIBE_TIMESTAMPS_NONE;
    if (supports_streaming) {
      struct transcribe_stream_params wstp;
      api.stream_params_init(&wstp);
      if (api.stream_begin(session, &wrp, &wstp) == TRANSCRIBE_OK) {
        struct transcribe_stream_update wupd;
        api.stream_update_init(&wupd);
        (void)api.stream_feed(session, warmup_pcm, 2560, &wupd);
        (void)api.stream_finalize(session, &wupd);
        (void)api.stream_reset(session);
      }
    } else {
      (void)api.run(session, warmup_pcm, 2560, &wrp);
    }
  }

  if (!write_frame(RESPONSE_READY, NULL, 0)) goto io_error;

  bool stream_active = false;
  char active_lang[MAX_LANG_BYTES + 1];
  active_lang[0] = '\0';

  struct transcribe_run_params rp;
  api.run_params_init(&rp);
  rp.timestamps = TRANSCRIBE_TIMESTAMPS_NONE;

  for (;;) {
    unsigned char header[5];
    if (!read_all(header, sizeof header)) {
      // Clean EOF when parent closes stdin on shutdown.
      break;
    }
    uint8_t cmd = header[0];
    uint32_t length = (uint32_t)header[1] | ((uint32_t)header[2] << 8) |
                      ((uint32_t)header[3] << 16) |
                      ((uint32_t)header[4] << 24);

    if (cmd == COMMAND_SHUTDOWN) {
      if (length != 0) {
        fail("invalid_shutdown_frame");
        break;
      }
      (void)write_frame(RESPONSE_CLOSED, NULL, 0);
      break;
    } else if (cmd == COMMAND_START) {
      if (length > MAX_LANG_BYTES) {
        fail("invalid_start_frame");
        break;
      }
      active_lang[0] = '\0';
      if (length > 0) {
        if (!read_all(active_lang, length)) goto io_error;
        active_lang[length] = '\0';
      }
      if (stream_active && supports_streaming) {
        (void)api.stream_reset(session);
      }
      api.run_params_init(&rp);
      rp.timestamps = TRANSCRIBE_TIMESTAMPS_NONE;
      if (active_lang[0] && strcmp(active_lang, "auto") != 0) {
        rp.language = active_lang;
      }

      offline_len = 0;
      last_partial_samples = 0;
      offline_partial_stride = OFFLINE_PARTIAL_STRIDE_SAMPLES;
      last_partial_text[0] = '\0';

      if (supports_streaming) {
        struct transcribe_stream_params stp;
        api.stream_params_init(&stp);
        struct transcribe_parakeet_buffered_stream_ext pk_buf;
        if (api.parakeet_buffered_stream_ext_init &&
            api.model_accepts_ext_kind(
                model, TRANSCRIBE_EXT_SLOT_STREAM,
                TRANSCRIBE_EXT_KIND_PARAKEET_BUFFERED_STREAM)) {
          // Low-latency buffered streaming (560ms total vs 2080ms default).
          api.parakeet_buffered_stream_ext_init(&pk_buf);
          pk_buf.left_ms = 2400;
          pk_buf.chunk_ms = 320;
          pk_buf.right_ms = 240;
          stp.family = &pk_buf.ext;
        }
        transcribe_status st = api.stream_begin(session, &rp, &stp);
        if (st != TRANSCRIBE_OK) {
          // Retry without language hint in case model rejects regional alias.
          rp.language = NULL;
          st = api.stream_begin(session, &rp, &stp);
        }
        if (st != TRANSCRIBE_OK) {
          fail("stream_start_failed");
          break;
        }
      }
      stream_active = true;
      if (!write_frame(RESPONSE_STREAM_STARTED, NULL, 0)) goto io_error;
    } else if (cmd == COMMAND_APPEND) {
      if (!stream_active || length == 0 || length > MAX_AUDIO_BYTES ||
          (length & 1) != 0) {
        fail("invalid_audio_frame");
        break;
      }
      if (!read_all(raw_buf, length)) goto io_error;
      uint32_t n_samples = length / 2;
      for (uint32_t i = 0; i < n_samples; ++i) {
        uint16_t bits =
            (uint16_t)raw_buf[i * 2] | ((uint16_t)raw_buf[i * 2 + 1] << 8);
        float_buf[i] = (float)(int16_t)bits / 32768.0f;
      }

      if (supports_streaming) {
        struct transcribe_stream_update upd;
        api.stream_update_init(&upd);
        if (api.stream_feed(session, float_buf, (int)n_samples, &upd) !=
            TRANSCRIBE_OK) {
          fail("stream_feed_failed");
          break;
        }
        if (upd.result_changed) {
          struct transcribe_stream_text txt;
          api.stream_text_init(&txt);
          if (api.stream_get_text(session, &txt) != TRANSCRIBE_OK) {
            fail("stream_text_failed");
            break;
          }
          const char *clean = trim_leading_space(txt.full_text);
          if (!emit_text(clean, RESPONSE_PARTIAL)) goto io_error;
        } else {
          if (!write_frame(RESPONSE_ACK, NULL, 0)) goto io_error;
        }
      } else {
        if (offline_len + n_samples > MAX_OFFLINE_SAMPLES) {
          fail("audio_limit_exceeded");
          break;
        }
        if (offline_len + n_samples > offline_cap) {
          size_t next_cap = offline_cap ? offline_cap * 2 : 16000 * 16;
          while (next_cap < offline_len + n_samples) next_cap *= 2;
          if (next_cap > MAX_OFFLINE_SAMPLES) next_cap = MAX_OFFLINE_SAMPLES;
          float *grown = realloc(offline_pcm, next_cap * sizeof(float));
          if (!grown) {
            fail("oom");
            break;
          }
          offline_pcm = grown;
          offline_cap = next_cap;
        }
        memcpy(offline_pcm + offline_len, float_buf, n_samples * sizeof(float));
        offline_len += n_samples;

        // Live streaming partials for offline models (SenseVoice, Parakeet TDT,
        // Whisper). Back off stride when decode exceeds 220 ms instead of stopping.
        bool emitted = false;
        if (offline_len - last_partial_samples >= offline_partial_stride) {
          last_partial_samples = offline_len;
          double t0 = now_ms();
          transcribe_status st =
              api.run(session, offline_pcm, (int)offline_len, &rp);
          double elapsed = now_ms() - t0;
          offline_partial_stride =
              next_offline_partial_stride(offline_partial_stride, elapsed);
          if (st == TRANSCRIBE_OK || st == TRANSCRIBE_ERR_OUTPUT_TRUNCATED ||
              st == TRANSCRIBE_ERR_OUTPUT_REPETITION) {
            const char *clean = trim_leading_space(api.full_text(session));
            size_t len = bounded_length(clean, MAX_TEXT_BYTES);
            if (len <= MAX_TEXT_BYTES && strcmp(clean, last_partial_text) != 0) {
              memcpy(last_partial_text, clean, len);
              last_partial_text[len] = '\0';
              if (!write_frame(RESPONSE_PARTIAL, clean, (uint32_t)len))
                goto io_error;
              emitted = true;
            }
          }
        }
        if (!emitted) {
          if (!write_frame(RESPONSE_ACK, NULL, 0)) goto io_error;
        }
      }
    } else if (cmd == COMMAND_FINISH) {
      if (!stream_active || length != 0) {
        fail("invalid_finish_frame");
        break;
      }
      const char *final_text = "";
      if (supports_streaming) {
        struct transcribe_stream_update fupd;
        api.stream_update_init(&fupd);
        if (api.stream_finalize(session, &fupd) != TRANSCRIBE_OK) {
          fail("stream_finalize_failed");
          break;
        }
        struct transcribe_stream_text txt;
        api.stream_text_init(&txt);
        if (api.stream_get_text(session, &txt) == TRANSCRIBE_OK) {
          final_text = trim_leading_space(txt.full_text);
        }
      } else if (offline_len > 0) {
        transcribe_status st =
            api.run(session, offline_pcm, (int)offline_len, &rp);
        bool usable_partial = (st == TRANSCRIBE_ERR_OUTPUT_TRUNCATED ||
                               st == TRANSCRIBE_ERR_OUTPUT_REPETITION);
        if (st != TRANSCRIBE_OK && !usable_partial && rp.language != NULL) {
          rp.language = NULL;
          st = api.run(session, offline_pcm, (int)offline_len, &rp);
          usable_partial = (st == TRANSCRIBE_ERR_OUTPUT_TRUNCATED ||
                            st == TRANSCRIBE_ERR_OUTPUT_REPETITION);
        }
        if (st != TRANSCRIBE_OK && !usable_partial) {
          fail("offline_run_failed");
          break;
        }
        final_text = trim_leading_space(api.full_text(session));
      }
      stream_active = false;
      offline_len = 0;
      last_partial_samples = 0;
      last_partial_text[0] = '\0';
      if (!emit_text(final_text, RESPONSE_FINAL) ||
          !write_frame(RESPONSE_CLOSED, NULL, 0)) {
        goto io_error;
      }
    } else if (cmd == COMMAND_CANCEL) {
      if (length != 0) {
        fail("invalid_cancel_frame");
        break;
      }
      if (stream_active && supports_streaming) {
        (void)api.stream_reset(session);
      }
      stream_active = false;
      offline_len = 0;
      last_partial_samples = 0;
      last_partial_text[0] = '\0';
      if (!write_frame(RESPONSE_CLOSED, NULL, 0)) goto io_error;
    } else {
      fail("unknown_command");
      break;
    }
  }

  free(offline_pcm);
  free(float_buf);
  free(raw_buf);
  api.session_free(session);
  api.model_free(model);
  dlclose(library);
  return 0;

io_error:
  free(offline_pcm);
  free(float_buf);
  free(raw_buf);
  api.session_free(session);
  api.model_free(model);
  dlclose(library);
  return errno == 0 ? 1 : errno;
}
