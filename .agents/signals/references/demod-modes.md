# Current demodulation modes

N-APT currently exposes these algorithms through the shared TypeScript demodulation processors:

- `fm`: FM audio processing.
- `fmDiscriminator`: FM discriminator path.
- `aptAudio`: recover APT audio.
- `aptImage`: recover an APT image.

The APT flow node consumes the complete contiguous I/Q channel produced by the
sidebar's file playback lifecycle. It demodulates the file to the 4,160-sample/s
APT line stream, locates line sync, and renders the two 909-pixel image channels
side by side. Keep source encoding metadata attached through conversion; supported
file inputs include 8-, 10-, 12-, and 16-bit integer I/Q. The node has an
image-only fast snapshot with a persisted stats toggle.

Current RTL-SDR and HackRF live profiles still emit 8-bit samples. The Rust
device contract now reports each backend's active encoding and supported bit
depths, the FFT path decodes signed/unsigned 8- and 16-bit containers including
10- and 12-bit aligned values, and managed live frames keep a U8 display view
beside the encrypted native-depth demodulation payload. A backend must return
the matching encoding on each `RawSamples` block and override its profile
metadata before advertising high-depth support.

FM audio needs a bounded, contiguous IQ window. Do not feed it only the most recent FFT frame. When tuning live, reject output from an older tune intent or source/session.

The demod route uses flow nodes such as Radio, Span, IQ Capture, FM, APT, and Output. Preserve their existing names and data contracts when modifying the flow.
