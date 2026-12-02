//! HTTP `Content-Encoding` parsing, one-shot request conversion, and the
//! incremental decoder used by the response stream.
use axum::{
    body::Bytes,
    http::{HeaderMap, header},
};
use flate2::{Compression, Decompress, FlushDecompress};
use std::io::{Read, Write};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContentEncoding {
    Identity,
    Gzip,
    Deflate,
    Zstd,
}

impl ContentEncoding {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Identity => "identity",
            Self::Gzip => "gzip",
            Self::Deflate => "deflate",
            Self::Zstd => "zstd",
        }
    }
    pub fn is_identity(self) -> bool {
        matches!(self, Self::Identity)
    }
    fn from_token(token: &str) -> Option<Self> {
        match token {
            "identity" => Some(Self::Identity),
            "gzip" | "x-gzip" => Some(Self::Gzip),
            "deflate" => Some(Self::Deflate),
            "zstd" => Some(Self::Zstd),
            _ => None,
        }
    }
}

#[derive(Debug, thiserror::Error, Clone, Copy, PartialEq, Eq)]
pub enum EncodingError {
    #[error("unsupported content encoding")]
    Unsupported,
    #[error("invalid compressed payload")]
    Invalid,
    #[error("decoded request body exceeds limit")]
    TooLarge,
}

/// Parses exactly one supported `Content-Encoding`; chains and brotli are
/// outside the phase-one contract.
pub fn parse_content_encoding(headers: &HeaderMap) -> Result<ContentEncoding, EncodingError> {
    let mut tokens = headers
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase)
        .collect::<Vec<_>>();
    match tokens.len() {
        0 => Ok(ContentEncoding::Identity),
        1 => {
            let token = tokens.remove(0);
            if token == "identity" {
                Ok(ContentEncoding::Identity)
            } else {
                ContentEncoding::from_token(&token).ok_or(EncodingError::Unsupported)
            }
        }
        _ => Err(EncodingError::Unsupported),
    }
}

/// Accepts an encoding when the downstream's `Accept-Encoding` allows it.
/// `identity` is acceptable by default unless explicitly excluded.
pub fn downstream_accepts(headers: &HeaderMap, encoding: ContentEncoding) -> bool {
    let mut raw = String::new();
    for value in headers.get_all(header::ACCEPT_ENCODING).iter() {
        let Ok(value) = value.to_str() else {
            return encoding.is_identity();
        };
        if !raw.is_empty() {
            raw.push(',');
        }
        raw.push_str(value);
    }
    if raw.is_empty() {
        return encoding.is_identity();
    }
    let mut wildcard = None;
    let mut explicit = None;
    for part in raw.split(',') {
        let mut fields = part.split(';');
        let token = fields
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if token.is_empty() {
            continue;
        }
        let mut q = 1.0_f32;
        for field in fields {
            if let Some((name, value)) = field.trim().split_once('=')
                && name.trim().eq_ignore_ascii_case("q")
                && let Ok(parsed) = value.trim().parse::<f32>()
            {
                q = parsed.clamp(0.0, 1.0);
            }
        }
        if token == "*" {
            wildcard = Some(q);
        } else if token == encoding.as_str()
            || token == "x-gzip" && encoding == ContentEncoding::Gzip
        {
            explicit = Some(q);
        }
    }
    let q = explicit
        .or(wildcard)
        .unwrap_or(if encoding.is_identity() { 1.0 } else { 0.0 });
    q > 0.0
}

const MAX_DECODED_CHUNK: usize = 16 * 1024 * 1024;
const MAX_GZIP_HEADER: usize = 64 * 1024;
const MAX_ZSTD_WINDOW_LOG: u32 = 23;

fn level(encoding: ContentEncoding, preset: crate::config::RequestCompressionLevel) -> i32 {
    use crate::config::RequestCompressionLevel as Level;
    match encoding {
        ContentEncoding::Zstd => match preset {
            Level::Fast => 1,
            Level::Balanced => 3,
            Level::Best => 9,
        },
        _ => match preset {
            Level::Fast => 1,
            Level::Balanced => 6,
            Level::Best => 9,
        },
    }
}

fn zlib_wrapped(prefix: &[u8]) -> bool {
    prefix.len() >= 2
        && (prefix[0] as u16 & 0x0f) == 8
        && ((prefix[0] as u16) << 8 | prefix[1] as u16).is_multiple_of(31)
}

fn read_limited(mut reader: impl Read, limit: usize) -> Result<Vec<u8>, EncodingError> {
    let mut out = Vec::new();
    let mut buf = [0_u8; 16 * 1024];
    loop {
        let read = reader.read(&mut buf).map_err(|_| EncodingError::Invalid)?;
        if read == 0 {
            return Ok(out);
        }
        if out.len() + read > limit {
            return Err(EncodingError::TooLarge);
        }
        out.extend_from_slice(&buf[..read]);
    }
}

/// Decodes a fully buffered request body.
pub fn decode_bytes(
    raw: &[u8],
    encoding: ContentEncoding,
    limit: usize,
) -> Result<Bytes, EncodingError> {
    let decoded = match encoding {
        ContentEncoding::Identity => {
            if raw.len() > limit {
                return Err(EncodingError::TooLarge);
            }
            raw.to_vec()
        }
        ContentEncoding::Gzip => read_limited(flate2::read::MultiGzDecoder::new(raw), limit)?,
        ContentEncoding::Deflate => {
            if zlib_wrapped(raw) {
                read_limited(flate2::read::ZlibDecoder::new(raw), limit)?
            } else {
                read_limited(flate2::read::DeflateDecoder::new(raw), limit)?
            }
        }
        ContentEncoding::Zstd => {
            let mut decoder =
                zstd::stream::read::Decoder::new(raw).map_err(|_| EncodingError::Invalid)?;
            decoder
                .window_log_max(MAX_ZSTD_WINDOW_LOG)
                .map_err(|_| EncodingError::Invalid)?;
            read_limited(decoder, limit)?
        }
    };
    Ok(Bytes::from(decoded))
}

/// Encodes a fully buffered logical body.
pub fn encode_bytes(
    decoded: &[u8],
    encoding: ContentEncoding,
    preset: crate::config::RequestCompressionLevel,
) -> Result<Bytes, EncodingError> {
    let level = level(encoding, preset);
    let mut out = Vec::new();
    match encoding {
        ContentEncoding::Identity => out.extend_from_slice(decoded),
        ContentEncoding::Gzip => {
            let mut encoder =
                flate2::write::GzEncoder::new(&mut out, Compression::new(level as u32));
            encoder
                .write_all(decoded)
                .and_then(|_| encoder.finish().map(|_| ()))
                .map_err(|_| EncodingError::Invalid)?;
        }
        ContentEncoding::Deflate => {
            let mut encoder =
                flate2::write::ZlibEncoder::new(&mut out, Compression::new(level as u32));
            encoder
                .write_all(decoded)
                .and_then(|_| encoder.finish().map(|_| ()))
                .map_err(|_| EncodingError::Invalid)?;
        }
        ContentEncoding::Zstd => {
            out = zstd::stream::encode_all(decoded, level).map_err(|_| EncodingError::Invalid)?;
        }
    }
    Ok(Bytes::from(out))
}

/// Incremental decoder for the upstream response stream. It never buffers the
/// whole body; compressed input can be split at arbitrary chunk boundaries.
pub enum StreamDecoder {
    Identity,
    Gzip {
        buffer: Vec<u8>,
        inflate: Option<Decompress>,
        trailer: usize,
        stream_end: bool,
    },
    Deflate {
        probe: Vec<u8>,
        inflate: Option<Decompress>,
        stream_end: bool,
    },
    Zstd {
        decoder: zstd::stream::raw::Decoder<'static>,
        stream_end: bool,
    },
}

impl StreamDecoder {
    pub fn new(encoding: ContentEncoding) -> Result<Self, EncodingError> {
        Ok(match encoding {
            ContentEncoding::Identity => Self::Identity,
            ContentEncoding::Gzip => Self::Gzip {
                buffer: Vec::new(),
                inflate: None,
                trailer: 0,
                stream_end: false,
            },
            ContentEncoding::Deflate => Self::Deflate {
                probe: Vec::new(),
                inflate: None,
                stream_end: false,
            },
            ContentEncoding::Zstd => {
                let mut decoder =
                    zstd::stream::raw::Decoder::new().map_err(|_| EncodingError::Invalid)?;
                decoder
                    .set_parameter(zstd::zstd_safe::DParameter::WindowLogMax(
                        MAX_ZSTD_WINDOW_LOG,
                    ))
                    .map_err(|_| EncodingError::Invalid)?;
                Self::Zstd {
                    decoder,
                    stream_end: false,
                }
            }
        })
    }

    pub fn push(&mut self, input: &[u8]) -> Result<Vec<u8>, EncodingError> {
        match self {
            Self::Identity => Ok(input.to_vec()),
            Self::Gzip {
                buffer,
                inflate,
                trailer,
                stream_end,
            } => {
                buffer.extend_from_slice(input);
                let mut out = Vec::new();
                loop {
                    if *trailer > 0 {
                        let take = (*trailer).min(buffer.len());
                        buffer.drain(..take);
                        *trailer -= take;
                        if *trailer > 0 {
                            break;
                        }
                        *stream_end = buffer.is_empty();
                        continue;
                    }
                    if let Some(decoder) = inflate.as_mut() {
                        if buffer.is_empty() {
                            *stream_end = false;
                            break;
                        }
                        let (decoded, ended, consumed) = push_inflate(decoder, buffer, false)?;
                        out.extend_from_slice(&decoded);
                        if out.len() > MAX_DECODED_CHUNK {
                            return Err(EncodingError::TooLarge);
                        }
                        buffer.drain(..consumed);
                        if ended {
                            *inflate = None;
                            *trailer = 8;
                            *stream_end = false;
                            continue;
                        }
                        if consumed == 0 && decoded.is_empty() {
                            return Err(EncodingError::Invalid);
                        }
                        if buffer.is_empty() {
                            *stream_end = false;
                            break;
                        }
                        continue;
                    }
                    if buffer.is_empty() {
                        break;
                    }
                    let Some(header_len) = gzip_header_len(buffer)? else {
                        if buffer.len() > MAX_GZIP_HEADER {
                            return Err(EncodingError::Invalid);
                        }
                        *stream_end = false;
                        break;
                    };
                    buffer.drain(..header_len);
                    *inflate = Some(Decompress::new(false));
                    *stream_end = false;
                }
                Ok(out)
            }
            Self::Deflate {
                probe,
                inflate,
                stream_end,
            } => {
                let mut body = input.to_vec();
                if inflate.is_none() {
                    probe.extend_from_slice(input);
                    if probe.len() < 2 {
                        return Ok(Vec::new());
                    }
                    let wrapped = zlib_wrapped(probe);
                    *inflate = Some(Decompress::new(wrapped));
                    body = std::mem::take(probe);
                    if body.len() > 2 {
                        // Keep the probe feed identical to later chunks; no
                        // special casing beyond creating the decoder.
                    }
                }
                let (out, ended, _) =
                    push_inflate(inflate.as_mut().expect("initialized"), &body, false)?;
                *stream_end |= ended;
                Ok(out)
            }
            Self::Zstd {
                decoder,
                stream_end,
            } => {
                use zstd::stream::raw::Operation;
                let mut out = Vec::new();
                let mut offset = 0;
                loop {
                    let mut chunk = vec![0_u8; 64 * 1024];
                    let status = decoder
                        .run_on_buffers(&input[offset..], &mut chunk)
                        .map_err(|_| EncodingError::Invalid)?;
                    out.extend_from_slice(&chunk[..status.bytes_written]);
                    if out.len() > MAX_DECODED_CHUNK {
                        return Err(EncodingError::TooLarge);
                    }
                    *stream_end = !input.is_empty() && status.remaining == 0;
                    offset += status.bytes_read;
                    if offset >= input.len() && status.bytes_written < chunk.len() {
                        break;
                    }
                    if status.bytes_read == 0 && status.bytes_written == 0 {
                        break;
                    }
                }
                Ok(out)
            }
        }
    }

    pub fn finish(&mut self) -> Result<Vec<u8>, EncodingError> {
        match self {
            Self::Identity => Ok(Vec::new()),
            Self::Gzip {
                buffer,
                inflate,
                trailer,
                stream_end,
            } => {
                if *trailer > 0 || !buffer.is_empty() || inflate.is_some() {
                    return Err(EncodingError::Invalid);
                }
                if *stream_end {
                    return Ok(Vec::new());
                }
                Err(EncodingError::Invalid)
            }
            Self::Deflate {
                probe,
                inflate,
                stream_end,
            } => {
                if probe.len() < 2 && inflate.is_none() {
                    return Err(EncodingError::Invalid);
                }
                let Some(inflate) = inflate.as_mut() else {
                    return Ok(Vec::new());
                };
                if *stream_end {
                    return Ok(Vec::new());
                }
                let (out, ended, _) = push_inflate(inflate, &[], true)?;
                if ended {
                    *stream_end = true;
                    Ok(out)
                } else {
                    Err(EncodingError::Invalid)
                }
            }
            Self::Zstd { stream_end, .. } => {
                if *stream_end {
                    Ok(Vec::new())
                } else {
                    Err(EncodingError::Invalid)
                }
            }
        }
    }
}

fn push_inflate(
    inflate: &mut Decompress,
    input: &[u8],
    finish: bool,
) -> Result<(Vec<u8>, bool, usize), EncodingError> {
    let mut out = Vec::new();
    let mut ended = false;
    let mut offset = 0;
    let flush = if finish {
        FlushDecompress::Finish
    } else {
        FlushDecompress::None
    };
    loop {
        let mut chunk = vec![0_u8; 64 * 1024];
        let before_in = inflate.total_in();
        let before_out = inflate.total_out();
        let status = inflate
            .decompress(&input[offset..], &mut chunk, flush)
            .map_err(|_| EncodingError::Invalid)?;
        let consumed = (inflate.total_in() - before_in) as usize;
        let produced = (inflate.total_out() - before_out) as usize;
        out.extend_from_slice(&chunk[..produced]);
        if out.len() > MAX_DECODED_CHUNK {
            return Err(EncodingError::TooLarge);
        }
        offset += consumed;
        if matches!(status, flate2::Status::StreamEnd) {
            ended = true;
            break;
        }
        if offset >= input.len() && produced < chunk.len() {
            break;
        }
        if consumed == 0 && produced == 0 {
            break;
        }
    }
    Ok((out, ended, offset))
}

fn gzip_header_len(buf: &[u8]) -> Result<Option<usize>, EncodingError> {
    if buf.len() < 10 {
        return Ok(None);
    }
    if buf[0] != 0x1f || buf[1] != 0x8b || buf[2] != 8 {
        return Err(EncodingError::Invalid);
    }
    let flags = buf[3];
    let mut index = 10;
    if flags & 0x04 != 0 {
        if buf.len() < index + 2 {
            return Ok(None);
        }
        let xlen = u16::from_le_bytes([buf[index], buf[index + 1]]) as usize;
        index += 2 + xlen;
        if buf.len() < index {
            return Ok(None);
        }
    }
    for flag in [0x08_u8, 0x10] {
        if flags & flag != 0 {
            let Some(end) = buf[index..].iter().position(|b| *b == 0) else {
                return Ok(None);
            };
            index += end + 1;
        }
    }
    if flags & 0x02 != 0 {
        index += 2;
        if buf.len() < index {
            return Ok(None);
        }
    }
    Ok(Some(index))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::RequestCompressionLevel;

    #[test]
    fn one_shot_round_trips_all_algorithms() {
        let source = b"{\"model\":\"m\",\"input\":\"hello hello hello\"}";
        for encoding in [
            ContentEncoding::Gzip,
            ContentEncoding::Deflate,
            ContentEncoding::Zstd,
        ] {
            let encoded =
                encode_bytes(source, encoding, RequestCompressionLevel::Balanced).unwrap();
            let decoded = decode_bytes(&encoded, encoding, 1024 * 1024).unwrap();
            assert_eq!(decoded.as_ref(), source);
        }
    }

    #[test]
    fn streaming_round_trips_split_chunks() {
        let source = vec![b'a'; 200_000];
        for encoding in [
            ContentEncoding::Gzip,
            ContentEncoding::Deflate,
            ContentEncoding::Zstd,
        ] {
            let encoded = encode_bytes(&source, encoding, RequestCompressionLevel::Fast).unwrap();
            let mut decoder = StreamDecoder::new(encoding).unwrap();
            let mut out = Vec::new();
            for chunk in encoded.chunks(7) {
                out.extend_from_slice(&decoder.push(chunk).unwrap());
            }
            out.extend_from_slice(&decoder.finish().unwrap());
            assert_eq!(out, source, "{encoding:?}");
        }
    }

    #[test]
    fn accept_encoding_honors_q_values() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::ACCEPT_ENCODING,
            "gzip, br;q=1, *;q=0".parse().unwrap(),
        );
        assert!(downstream_accepts(&headers, ContentEncoding::Gzip));
        assert!(!downstream_accepts(&headers, ContentEncoding::Identity));
        headers.insert(
            header::ACCEPT_ENCODING,
            "gzip;q=0, deflate".parse().unwrap(),
        );
        assert!(!downstream_accepts(&headers, ContentEncoding::Gzip));
        assert!(downstream_accepts(&headers, ContentEncoding::Deflate));
        assert!(downstream_accepts(&headers, ContentEncoding::Identity));
        headers.insert(header::ACCEPT_ENCODING, "gzip;Q=0".parse().unwrap());
        assert!(!downstream_accepts(&headers, ContentEncoding::Gzip));

        // 多条 Accept-Encoding 字段行必须合并解析；后面的 gzip;q=0 覆盖
        // 前面的通配符，不能因为只看了第一行而错误透传。
        headers.clear();
        headers.append(header::ACCEPT_ENCODING, "*;q=1".parse().unwrap());
        headers.append(header::ACCEPT_ENCODING, "gzip;q=0".parse().unwrap());
        assert!(!downstream_accepts(&headers, ContentEncoding::Gzip));
        assert!(downstream_accepts(&headers, ContentEncoding::Deflate));
    }

    #[test]
    fn level_presets_are_locked() {
        use RequestCompressionLevel::{Balanced, Best, Fast};
        for (encoding, fast, balanced, best) in [
            (ContentEncoding::Gzip, 1, 6, 9),
            (ContentEncoding::Deflate, 1, 6, 9),
            (ContentEncoding::Zstd, 1, 3, 9),
        ] {
            assert_eq!(level(encoding, Fast), fast);
            assert_eq!(level(encoding, Balanced), balanced);
            assert_eq!(level(encoding, Best), best);
        }
    }

    #[test]
    fn rejects_unbounded_gzip_headers() {
        let mut decoder = StreamDecoder::new(ContentEncoding::Gzip).unwrap();
        let mut header = vec![0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3];
        header.extend(std::iter::repeat_n(b'a', MAX_GZIP_HEADER));
        assert!(matches!(decoder.push(&header), Err(EncodingError::Invalid)));
    }

    #[test]
    fn decodes_all_gzip_members() {
        let first =
            encode_bytes(b"one", ContentEncoding::Gzip, RequestCompressionLevel::Fast).unwrap();
        let second =
            encode_bytes(b"two", ContentEncoding::Gzip, RequestCompressionLevel::Fast).unwrap();
        let mut joined = first.to_vec();
        joined.extend_from_slice(&second);
        assert_eq!(
            decode_bytes(&joined, ContentEncoding::Gzip, 1024)
                .unwrap()
                .as_ref(),
            b"onetwo"
        );
    }

    #[test]
    fn streaming_decodes_all_gzip_members() {
        let first =
            encode_bytes(b"one", ContentEncoding::Gzip, RequestCompressionLevel::Fast).unwrap();
        let second =
            encode_bytes(b"two", ContentEncoding::Gzip, RequestCompressionLevel::Fast).unwrap();
        let mut joined = first.to_vec();
        joined.extend_from_slice(&second);
        let mut decoder = StreamDecoder::new(ContentEncoding::Gzip).unwrap();
        let mut out = Vec::new();
        for chunk in joined.chunks(3) {
            out.extend_from_slice(&decoder.push(chunk).unwrap());
        }
        out.extend_from_slice(&decoder.finish().unwrap());
        assert_eq!(out, b"onetwo");
    }

    #[test]
    fn streaming_accepts_large_first_gzip_frame() {
        let mut state = 0x1234_5678_u32;
        let source = (0..300_000)
            .map(|_| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (state >> 24) as u8
            })
            .collect::<Vec<_>>();
        let encoded = encode_bytes(
            &source,
            ContentEncoding::Gzip,
            RequestCompressionLevel::Fast,
        )
        .unwrap();
        assert!(encoded.len() > MAX_GZIP_HEADER);
        let mut decoder = StreamDecoder::new(ContentEncoding::Gzip).unwrap();
        let mut out = decoder.push(&encoded).unwrap();
        out.extend_from_slice(&decoder.finish().unwrap());
        assert_eq!(out, source);
    }

    #[test]
    fn streaming_decodes_all_zstd_frames() {
        let first =
            encode_bytes(b"one", ContentEncoding::Zstd, RequestCompressionLevel::Fast).unwrap();
        let second =
            encode_bytes(b"two", ContentEncoding::Zstd, RequestCompressionLevel::Fast).unwrap();
        let mut joined = first.to_vec();
        joined.extend_from_slice(&second);
        let mut decoder = StreamDecoder::new(ContentEncoding::Zstd).unwrap();
        let mut out = Vec::new();
        for chunk in joined.chunks(3) {
            out.extend_from_slice(&decoder.push(chunk).unwrap());
        }
        out.extend_from_slice(&decoder.finish().unwrap());
        assert_eq!(out, b"onetwo");
    }

    #[test]
    fn streaming_rejects_truncated_later_zstd_frame() {
        let first =
            encode_bytes(b"one", ContentEncoding::Zstd, RequestCompressionLevel::Fast).unwrap();
        let second = encode_bytes(
            &[b'a'; 100_000],
            ContentEncoding::Zstd,
            RequestCompressionLevel::Fast,
        )
        .unwrap();
        let mut joined = first.to_vec();
        joined.extend_from_slice(&second[..second.len() / 2]);
        let mut decoder = StreamDecoder::new(ContentEncoding::Zstd).unwrap();
        let _ = decoder.push(&joined).unwrap();
        assert!(decoder.finish().is_err());
    }

    #[test]
    fn streaming_rejects_truncated_payloads() {
        let source = vec![b'a'; 100_000];
        for encoding in [
            ContentEncoding::Gzip,
            ContentEncoding::Deflate,
            ContentEncoding::Zstd,
        ] {
            let encoded = encode_bytes(&source, encoding, RequestCompressionLevel::Fast).unwrap();
            let cut = if encoding == ContentEncoding::Gzip {
                encoded.len() - 12
            } else {
                encoded.len() - 4
            };
            let mut decoder = StreamDecoder::new(encoding).unwrap();
            let _ = decoder.push(&encoded[..cut]).unwrap();
            assert!(
                decoder.finish().is_err(),
                "{encoding:?} accepted truncation"
            );
        }
    }

    #[test]
    fn one_shot_rejects_oversized_decoded_body() {
        let source = vec![0_u8; MAX_DECODED_CHUNK + 64 * 1024];
        for encoding in [
            ContentEncoding::Gzip,
            ContentEncoding::Deflate,
            ContentEncoding::Zstd,
        ] {
            let encoded = encode_bytes(&source, encoding, RequestCompressionLevel::Fast).unwrap();
            assert!(
                matches!(
                    decode_bytes(&encoded, encoding, MAX_DECODED_CHUNK),
                    Err(EncodingError::TooLarge)
                ),
                "{encoding:?} accepted an oversized decoded body"
            );
        }
    }
}
