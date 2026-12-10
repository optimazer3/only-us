use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::{RngCore, rngs::OsRng};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub const SESSION_SECONDS: u32 = 30 * 24 * 60 * 60;

pub fn token() -> Result<String, rand::Error> {
    let mut bytes = [0; 32];
    OsRng.try_fill_bytes(&mut bytes)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub fn valid_token(token: &str) -> bool {
    token.len() == 43
        && URL_SAFE_NO_PAD
            .decode(token)
            .is_ok_and(|bytes| bytes.len() == 32)
}

pub fn digest(namespace: &[u8], token: &str) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(namespace);
    hash.update([0]);
    hash.update(token.as_bytes());
    hash.finalize().to_vec()
}

pub fn csrf_token(session_token: &str) -> String {
    URL_SAFE_NO_PAD.encode(digest(b"only-us-csrf", session_token))
}

pub fn csrf_matches(expected: &str, supplied: &str) -> bool {
    supplied.as_bytes().ct_eq(expected.as_bytes()).into()
}

pub fn hash_password(password: &str) -> Result<String, argon2::password_hash::Error> {
    Argon2::default()
        .hash_password(password.as_bytes(), &SaltString::generate(&mut OsRng))
        .map(|hash| hash.to_string())
}

pub fn verify_password(hash: &str, password: &str) -> bool {
    PasswordHash::new(hash)
        .and_then(|hash| Argon2::default().verify_password(password.as_bytes(), &hash))
        .is_ok()
}

pub struct RateLimit {
    window: Mutex<(Instant, u32)>,
    attempts: u32,
}

impl RateLimit {
    pub fn per_minute(attempts: u32) -> Self {
        Self {
            window: Mutex::new((Instant::now(), 0)),
            attempts,
        }
    }

    pub fn allow(&self) -> bool {
        let Ok(mut window) = self.window.lock() else {
            return false;
        };
        if window.0.elapsed() >= Duration::from_secs(60) {
            *window = (Instant::now(), 0);
        }
        if window.1 >= self.attempts {
            return false;
        }
        window.1 += 1;
        true
    }
}
