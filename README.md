# 붉은 전선 v14-A — CC0 실제 녹음 사운드 전면 개편 · 밤낮·날씨

2차대전 유럽을 배경으로 한 탑뷰 2D 손그림 상시 거점 점령 전쟁 슈팅 게임의 v14-A입니다.
v13h(`work/redfront-v13/`)를 베이스로 회의실 방 `7b341c5d1f1b` v14 최종안의 **v14-A**(① 사운드 전면 개편, ② 밤낮·날씨·60fps)를 구현했습니다.

- 라이브: https://lay0411-svg.github.io/red-front/?v=14 (성능: `?debug=perf&v=14`)
- 구성: `work/redfront-v14a/` 모듈(`v14a_audio_data.js`[CC0 샘플 base64], `v14a_env_system.js`[Claude `window.V14ENV`], `v14a_audio.js`[`window.V14AUDIO`], `v13_audio_fx.js`, `v12_systems.js`, `part0~5`, `build.py`) → `index.html` 빌드(441KB) + 기존 에셋 48장 유지(`rf_*.png` 40, `house0~2.png`, `tree0~3.png`, `grass.jpg`). 390×844 세로 기준.
- 분업: 환경 모듈 `v14a_env_system.js`(`window.V14ENV`, selfTest 21/21) **Claude(claude.ai)** 작성 → **박비서**가 CC0 오디오 뱅크 제작·전체 통합·검증·배포. **Hark(app.hark.com)** 에 독립 검증 의뢰.

## v14-A 구현
1. **CC0 1.0 실제 녹음 오디오 뱅크 29종** (22050Hz 모노 MP3, base64 내장 159,680자 ≈ 155.9KB):
   - 차량: 디젤 아이들·가속 루프 2종, 타이어·브레이크·문 / 총기: 소총·AR 2변주, MG(실제 AK 4연발) 2변주, SMG 2변주, 저격 2변주 / 피격: 육체 둔탁 2, 철판 도탄 3(피치 1.5→0.62 하강), 모래·흙 3 / 폭발: 근거리 2 + 먼 폭발 1 / 비명·비·바람·천둥 2
   - 출처: OpenGameArt CC0 페이지만 사용(100 CC0 SFX 1·2, the free firearm sound library/AK47, gunshots(Black Powder), 100 CC0 SFX×2(thunder/stones), pings and scrapes, explosion-0, Muffled Distant Explosion, amb rain loop 1, rain long thunder, wind woosh loop, car sound effects pack, generator loop, 37 hits/punches, grunts of male death and pain). 상세 `work/redfront-v14a/audio_out/CREDITS.md`.
2. **재생 규칙**: `AudioBuffer` 1회 디코드(29/29, ~130ms) + 합성 레이어(V13FX 비명·먼 포성·노이즈 발소리) 하이브리드 · 보이스 풀 8 · 전역 동시 6 · 프레임당 1소스 · 900px 컷 · 감쇠 `(1-d/900)^1.2` · 피격 피치 ±8% · 같은 위치 0.2초 중복 방지 · 차량 루프는 탑승 중 또는 300px 내(정지=아이들, 이동=가속 루프, 속도 비례 피치 +15%, 220px/s=1.15) · AudioContext 1개 · 첫 제스처 resume · 음소거 토글 유지.
3. **하루 480초**: 낮 55%(264초)·황혼 15%(72초)·밤 30%(144초). 밤 시야 ×0.55, NPC 시야 −45%(추가), NPC 명중 −15%(확산 ×1/0.85), 어둠 오버레이 α 0.45(오프스크린 1장 캐시·리사이즈만 재생성).
4. **조명탄**: 300원·12초·반경 260px·쿨 20초 (`조명탄` 버튼/F, 전방 90px 지점). 총구 화염 0.05초, 차량 헤드라이트 220px 원뿔, 번개 섬광 0.12초 → 2~4초 뒤 천둥(비 60~120초 중 3~8초 간격).
5. **날씨 60~120초 전환**: 맑음 55%·비 20%·눈 10%·바람 15%. 비(노면 마찰 ×0.9·시야 ×0.9·빗소리), 눈(이동 ×0.9·엄폐 시 시야 ×0.85), 바람(20~80px/s·낙하산 ±60px·포탄 ±18px·연기 흐름). 입자 풀 90·30Hz 갱신·화면 밖 스킵, 야간 시야 격자 40px 33×33 0.5초 분할 갱신, LOD 2600px 밖 스킵.
6. **HUD**: 상단 우측 시간·날씨 아이콘(`20:00 밤` `☂ 비 58s`), ⚙ 설정에 `[날씨 ON/OFF]`(끄면 맑음 고정·조명탄 거부), `조명탄 300` 버튼(쿨다운 표시).
7. **v13 기능 유지**: look-ahead 카메라, 상시 대기 트럭 2대·왕복 셔틀·경유 정차 2.5초·25초 보급, '따라와' 절대 추종, 조심 이동, V13FX 합성 비명·먼 포성, 위협 마커·히트마커·제압 비네트·상태점·핑, 200명 20Hz sim 60fps.

## 조작
- 왼쪽 캔버스 드래그: 이동(조이스틱) · **사격 버튼: 누른 채 끌어 조준 → 떼면 발사**
- 수류탄 드래그 · `재장전`(R) · `분대 트럭`/`중도 하차`/`탑승` · `낙하산 공수` · `무전 보급`(T) · `의무병 호출` · `폭격 요청` · `단발/연발`(V) · 자세(C) · 음소거(M) · `조명탄`(F)
- **⚙ 설정**: 카메라 앞당김 ON/OFF · 사운드 음소거 ON/OFF · 날씨 ON/OFF
- 미니맵 탭 → 전체 전장 지도 → 진격 핀

## 옵션 · 검수 훅
- `?v=14`, `?debug=perf&v=14`, `?seed=N`, `?manual=1`
- `window.__RF`: 기존 v13 훅 + `envInfo/envSetPhase/envSetTime/envSetWeather/envSetWeatherOn/envUseFlare/envFlareAt/envForceLightning/envOffsets/audioBankInfo/audioPlay/audioThunder/audioBankReset/audioFrame`, `state()`(env·audioBank 포함)
