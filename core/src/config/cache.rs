use super::validate::{ConfigError, Result, require};
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, AeadCore, OsRng},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// 格式：版本 magic + 96-bit 随机 nonce + AES-GCM ciphertext/tag。
#[derive(Clone)]
pub struct ConfigCache {
    pub path: PathBuf,
    key: [u8; 32],
}
impl ConfigCache {
    pub fn new(dir: &Path, encoded_key: &str) -> Result<Self> {
        let decoded = STANDARD
            .decode(encoded_key)
            .map_err(|_| ConfigError("CORE_CACHE_KEY".into()))?;
        let key = decoded
            .try_into()
            .map_err(|_| ConfigError("CORE_CACHE_KEY".into()))?;
        Ok(Self {
            path: dir.join("config.enc"),
            key,
        })
    }
    pub fn read(&self) -> Result<Vec<u8>> {
        let data = std::fs::read(&self.path).map_err(|_| ConfigError("cache.read".into()))?;
        require(
            data.len() >= 4 + 12 + 16 && &data[..4] == b"TNC1",
            "cache.format",
        )?;
        Aes256Gcm::new((&self.key).into())
            .decrypt((&data[4..16]).into(), &data[16..])
            .map_err(|_| ConfigError("cache.decrypt".into()))
    }
    pub fn write(&self, bytes: &[u8]) -> Result<()> {
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let encrypted = Aes256Gcm::new((&self.key).into())
            .encrypt(&nonce, bytes)
            .map_err(|_| ConfigError("cache.encrypt".into()))?;
        let mut data = b"TNC1".to_vec();
        data.extend_from_slice(&nonce);
        data.extend_from_slice(&encrypted);
        let parent = self
            .path
            .parent()
            .ok_or_else(|| ConfigError("cache.path".into()))?;
        std::fs::create_dir_all(parent).map_err(|_| ConfigError("cache.directory".into()))?;
        let tmp = parent.join(format!(".config-{}.tmp", Uuid::now_v7()));
        let result = (|| -> std::io::Result<()> {
            use std::io::Write;
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut f = options.open(&tmp)?;
            f.write_all(&data)?;
            f.sync_all()?;
            std::fs::rename(&tmp, &self.path)?;
            std::fs::File::open(parent)?.sync_all()
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result.map_err(|_| ConfigError("cache.write".into()))
    }
}
