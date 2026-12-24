'use strict';
// Optional Google Drive upload, using your own OAuth client (type "Desktop app").
// Scope is drive.file: nottee can only see the files it created itself.

const crypto = require('node:crypto');

const ENDPOINTS = {
  auth: process.env.NOTTEE_GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  token: process.env.NOTTEE_GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
  api: process.env.NOTTEE_GOOGLE_DRIVE_URL || 'https://www.googleapis.com/drive/v3',
  upload: process.env.NOTTEE_GOOGLE_UPLOAD_URL || 'https://www.googleapis.com/upload/drive/v3',
};
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

const base64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

class Drive {
  constructor(getConfig, saveConfig) {
    this.getConfig = getConfig;
    this.saveConfig = saveConfig;
    this.pending = new Map(); // state -> { verifier, redirectUri, createdAt }
    this.access = null; // { token, expiresAt }
  }

  get cfg() {
    return this.getConfig().drive;
  }

  isConnected() {
    return Boolean(this.cfg.clientId && this.cfg.refreshToken);
  }

  startAuth(redirectUri) {
    if (!this.cfg.clientId) throw Object.assign(new Error('Add your Google OAuth client ID first.'), { status: 400 });
    const state = base64url(crypto.randomBytes(24));
    const verifier = base64url(crypto.randomBytes(48));
    const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
    for (const [key, value] of this.pending) if (Date.now() - value.createdAt > 15 * 60000) this.pending.delete(key);
    this.pending.set(state, { verifier, redirectUri, createdAt: Date.now() });
    const params = new URLSearchParams({
      client_id: this.cfg.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return `${ENDPOINTS.auth}?${params}`;
  }

  async finishAuth(state, code) {
    const pending = this.pending.get(state);
    if (!pending) throw Object.assign(new Error('This sign-in link has expired. Start again from Settings.'), { status: 400 });
    this.pending.delete(state);
    if (Date.now() - pending.createdAt > 15 * 60000) throw Object.assign(new Error('This sign-in link has expired. Start again from Settings.'), { status: 400 });
    const body = new URLSearchParams({
      client_id: this.cfg.clientId,
      code,
      code_verifier: pending.verifier,
      grant_type: 'authorization_code',
      redirect_uri: pending.redirectUri,
    });
    if (this.cfg.clientSecret) body.set('client_secret', this.cfg.clientSecret);
    const data = await postForm(ENDPOINTS.token, body);
    if (!data.refresh_token) throw new Error('Google did not return a refresh token. Remove nottee under myaccount.google.com/permissions and connect again.');
    this.access = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 3000) * 1000 };
    const config = this.getConfig();
    config.drive.refreshToken = data.refresh_token;
    config.drive.enabled = true;
    config.drive.folderId = '';
    this.saveConfig(config);
  }

  disconnect() {
    const config = this.getConfig();
    config.drive.refreshToken = '';
    config.drive.folderId = '';
    config.drive.enabled = false;
    this.access = null;
    this.saveConfig(config);
  }

  async token() {
    if (this.access && this.access.expiresAt - Date.now() > 60000) return this.access.token;
    if (!this.cfg.refreshToken) throw new Error('Google Drive is not connected.');
    const body = new URLSearchParams({
      client_id: this.cfg.clientId,
      grant_type: 'refresh_token',
      refresh_token: this.cfg.refreshToken,
    });
    if (this.cfg.clientSecret) body.set('client_secret', this.cfg.clientSecret);
    const data = await postForm(ENDPOINTS.token, body);
    this.access = { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 3000) * 1000 };
    return this.access.token;
  }

  async request(url, options = {}) {
    const token = await this.token();
    const res = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const message = (data.error && (data.error.message || data.error_description)) || text.slice(0, 200) || res.statusText;
      throw Object.assign(new Error(`Google Drive: ${message}`), { status: res.status });
    }
    return data;
  }

  async ensureFolder() {
    if (this.cfg.folderId) return this.cfg.folderId;
    const folder = await this.request(`${ENDPOINTS.api}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: this.cfg.folderName || 'nottee', mimeType: 'application/vnd.google-apps.folder' }),
    });
    const config = this.getConfig();
    config.drive.folderId = folder.id;
    this.saveConfig(config);
    return folder.id;
  }

  // Creates the transcript in Drive, or replaces its content if it is already there.
  async uploadMeeting(meeting, markdown, baseName) {
    const asDoc = this.cfg.format === 'gdoc';
    const name = asDoc ? baseName : `${baseName}.md`;
    const existingId = meeting.drive && meeting.drive.fileId && meeting.drive.format === this.cfg.format ? meeting.drive.fileId : '';

    const send = async (fileId) => {
      const metadata = { name };
      if (!fileId) {
        metadata.parents = [await this.ensureFolder()];
        if (asDoc) metadata.mimeType = 'application/vnd.google-apps.document';
      }
      const boundary = `nottee_${crypto.randomBytes(12).toString('hex')}`;
      const body = [
        `--${boundary}\r\n`,
        'Content-Type: application/json; charset=UTF-8\r\n\r\n',
        JSON.stringify(metadata),
        `\r\n--${boundary}\r\n`,
        'Content-Type: text/markdown; charset=UTF-8\r\n\r\n',
        markdown,
        `\r\n--${boundary}--`,
      ].join('');
      const target = fileId ? `${ENDPOINTS.upload}/files/${encodeURIComponent(fileId)}` : `${ENDPOINTS.upload}/files`;
      return this.request(`${target}?uploadType=multipart&fields=id,webViewLink`, {
        method: fileId ? 'PATCH' : 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      });
    };

    let file;
    try {
      file = await send(existingId);
    } catch (err) {
      if (!existingId || err.status !== 404) {
        // The stored folder may have been deleted in Drive: forget it and retry once.
        if (!existingId && err.status === 404 && this.cfg.folderId) {
          const config = this.getConfig();
          config.drive.folderId = '';
          this.saveConfig(config);
          file = await send('');
        } else {
          throw err;
        }
      } else {
        file = await send(''); // the file was removed from Drive, upload a fresh copy
      }
    }
    return { fileId: file.id, link: file.webViewLink || '', format: this.cfg.format, syncedAt: new Date().toISOString(), error: '' };
  }
}

async function postForm(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google sign-in failed: ${data.error_description || data.error || res.statusText}`);
  return data;
}

module.exports = { Drive, ENDPOINTS, SCOPE };
