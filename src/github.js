// Keeps saved analyses and the word book in a private GitHub repository, so they survive a new
// phone or a cleared browser and show up on every device. IndexedDB stays the working copy:
// the app reads from it, and this module pulls from / pushes to the repository around it.
//
// Layout in the repository:
//   songs/<key>.json   one saved analysis (song or Bible passage), the same object IndexedDB holds
//   wordbook.json      { updatedAt, items }
//
// The token is a fine-grained personal access token limited to that one repository
// (Contents: read and write). It lives in this browser only and goes to api.github.com only.

const API = "https://api.github.com";

export class GitHubError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// UTF-8 safe base64 (GitHub's contents API speaks base64).
const toB64 = (text) => {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const fromB64 = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

export function parseRepo(text) {
  const m = String(text || "").trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$|\/$/g, "").match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
  return m ? { owner: m[1], repo: m[2] } : null;
}

export function createSync({ repo: repoText, token }) {
  const r = parseRepo(repoText);
  if (!r || !token) return null;
  const base = `${API}/repos/${r.owner}/${r.repo}`;

  async function call(method, path, body) {
    let res;
    try {
      res = await fetch(base + path, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
    } catch {
      throw new GitHubError("GitHub에 연결할 수 없습니다. 인터넷 연결을 확인해 주세요.", 0);
    }
    if (res.status === 404 && method === "GET") return null;
    if (!res.ok) {
      const msg = {
        401: "GitHub 토큰이 올바르지 않거나 만료되었습니다. 설정에서 새 토큰을 넣어 주세요.",
        403: "이 토큰으로는 저장소에 쓸 수 없습니다. 토큰의 Contents 권한(읽기·쓰기)을 확인해 주세요.",
        404: "저장소를 찾을 수 없습니다. 저장소 이름과, 토큰이 그 저장소에 권한이 있는지 확인해 주세요.",
        409: "저장소가 그 사이 바뀌었습니다.",
        422: "GitHub가 요청을 거부했습니다.",
      }[res.status] || `GitHub 오류 (${res.status})`;
      throw new GitHubError(msg, res.status);
    }
    return res.status === 204 ? null : res.json();
  }

  // Checks access and refuses a public repository: saved analyses contain full lyrics and Bible
  // text that must not be published.
  async function check() {
    const info = await call("GET", "");
    if (!info) throw new GitHubError("저장소를 찾을 수 없습니다. 저장소 이름과, 토큰이 그 저장소에 권한이 있는지 확인해 주세요.", 404);
    if (!info.private) throw new GitHubError("공개 저장소에는 저장하지 않습니다. 가사·성경 본문이 공개되기 때문입니다. 비공개 저장소를 지정해 주세요.", 0);
    if (info.permissions && !info.permissions.push) throw new GitHubError("이 토큰으로는 저장소에 쓸 수 없습니다. 토큰의 Contents 권한(읽기·쓰기)을 확인해 주세요.", 403);
    return info;
  }

  // { key -> sha } for every saved analysis in the repository.
  async function listSongs() {
    const items = await call("GET", "/contents/songs");
    const out = new Map();
    for (const it of items || []) {
      const m = it.type === "file" && it.name.match(/^([0-9a-f]{64})\.json$/);
      if (m) out.set(m[1], it.sha);
    }
    return out;
  }

  async function getFile(path) {
    const f = await call("GET", "/contents/" + path);
    return f ? { sha: f.sha, data: JSON.parse(fromB64(f.content)) } : null;
  }

  // Writes a file; on a stale or unknown sha, looks the current one up and tries once more
  // (last writer wins - this is one person's notebook).
  async function putFile(path, data, sha, message) {
    const body = (s) => ({ message, content: toB64(JSON.stringify(data, null, 1)), ...(s ? { sha: s } : {}) });
    try {
      return (await call("PUT", "/contents/" + path, body(sha))).content.sha;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      const cur = await call("GET", "/contents/" + path);
      return (await call("PUT", "/contents/" + path, body(cur?.sha))).content.sha;
    }
  }

  async function deleteFile(path, sha, message) {
    const s = sha || (await call("GET", "/contents/" + path))?.sha;
    if (s) await call("DELETE", "/contents/" + path, { message, sha: s });
  }

  return {
    label: `${r.owner}/${r.repo}`,
    check,
    listSongs,
    getSong: (key) => getFile(`songs/${key}.json`),
    putSong: (song, sha) => putFile(`songs/${song.key}.json`, song, sha, `저장: ${song.title || song.key.slice(0, 8)}`),
    deleteSong: (key, sha, title) => deleteFile(`songs/${key}.json`, sha, `삭제: ${title || key.slice(0, 8)}`),
    getWordbook: () => getFile("wordbook.json"),
    putWordbook: (book, sha) => putFile("wordbook.json", book, sha, "단어장 저장"),
  };
}
