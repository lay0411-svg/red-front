// 붉은 전선 M1 — 아틀라스 로더
// assets/sprites/atlas.json 을 읽는다. 지금은 placeholder(combined), Blender 결과물(split)도 같은 로더로 읽는다.
// Blender 산출물로 바꾸려면 assets/sprites/ 안의 PNG + atlas.json 만 덮어쓰면 된다.

export const DIR_NAMES = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

export function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image load failed: " + url));
    img.src = url;
  });
}

export async function loadAtlas(baseUrl = "assets/sprites/") {
  let manifest;
  try {
    const res = await fetch(baseUrl + "atlas.json", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    manifest = await res.json();
  } catch (e) {
    // atlas.json 이 없으면 최소 내장 매니페스트(없는 파일)로 실패를 명확히 알린다.
    throw new Error("atlas.json 로드 실패: " + e.message);
  }

  const images = {};
  for (const [key, file] of Object.entries(manifest.sheets || {})) {
    images[key] = await loadImage(baseUrl + file);
  }
  if (manifest.props) {
    for (const [, prop] of Object.entries(manifest.props)) {
      if (prop.sheet) prop.image = await loadImage(baseUrl + prop.sheet);
    }
  }

  // 역할 빠른 조회
  const roleByKey = {};
  for (const r of manifest.roles || []) roleByKey[r.key] = r;

  return {
    baseUrl,
    manifest,
    images,
    roleByKey,
    source: manifest.source || "placeholder",
    mode: manifest.mode || "combined",
    isBlender: manifest.source === "blender",
  };
}

// 단위 facing(화면 기준 라디안: 0=북/위, 시계방향) → 8방향 인덱스
export function dir8FromAngle(a) {
  let k = Math.round(a / (Math.PI / 4));
  k = ((k % 8) + 8) % 8;
  return k;
}

// 16방향 인덱스 (Blender split 상체용)
export function dir16FromAngle(a) {
  let k = Math.round(a / (Math.PI / 8));
  k = ((k % 16) + 16) % 16;
  return k;
}
