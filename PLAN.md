# YaM: анализ проблемы с лайками и план доработки

## Приоритеты (что и в каком порядке делаем)

1. **Не сломать gapless-воспроизведение FLAC** — это базовое требование, все изменения проверяются против него (раздел «Что НЕ трогать»).
2. **Плейлисты не «прыгают»**: видим один порядок в UI, играет другой (раздел 8).
3. **Стандартные плейлисты** Яндекса в навигации (раздел 9).
4. **Поиск композиций** — сейчас странный: треки в результатах имеют type `folder` и не играют (раздел 9).
5. **Адекватное отображение типа композиции и статусов** (flac/mp3, битрейт) — раздел 6.
6. **Лайки** — разделы 1–3.

## TL;DR

1. **В текущем HEAD (03d3f67) кода лайков вообще нет.** Он был удалён коммитом `8658271` («Принудительное восстановление файлов из резервной копии»), который откатил `index.js`, `playlist.js`, `UIConfig.json`, `i18n`. Полная версия лежит в истории: `git show 88d19a3:index.js` / `git show 88d19a3:playlist.js`.
2. **Гипотеза про «стрим ≠ композиция» по сути верна, но причина другая.** В Яндексе у трека один `track.id` — для лайка, для FLAC-стрима, для радио. ID теряется не на стороне Яндекса, а при переходе в MPD: Volumio в consume-режиме отдаёт состояние, где `uri` = URL потока (прокси или `get-mp3`), а не `yam/track/<id>`.
3. **Prefetch перезаписывает `self.current_track`** (`onTrackChanging` вызывается и в `prefetch`), поэтому даже fallback «взять текущий трек» даёт *следующий* трек.
4. **Формат id `trackId:albumId` не принимается likes API** — нужен только числовой `trackId`.
5. **Сердечко в UI Volumio рисуется из внутренней базы «Избранного» Volumio**, а не из статуса аккаунта Яндекса. Успешный лайк в Яндексе сам по себе не покажет сердечко.
6. **Кнопка «Назад» ломается из-за MPD, а не Яндекса:** плагин держит в плейлисте MPD только `[текущий, prefetch'енный]` и включает consume-режим MPD (сыгранные треки удаляются), поэтому MPD `previous` с позиции 0 ничего не делает (см. раздел 5).

---

## 1. Как лайк проходит через Volumio (проверено по исходникам `volumio/volumio3-backend`)

| Шаг | Код | Что приходит плагину |
|---|---|---|
| Клик сердечка | WS event `addToFavourites` / `removeFromFavourites` | `data = {uri, service, title, albumart}` |
| Роутинг | `app/playlistManager.js:180` `addToFavourites` | если у сервиса есть метод `addToFavourites` → `plugin.addToFavourites({uri, service})`; **внутренняя база Избранного при этом НЕ пополняется** |
| Отмена | `playlistManager.js:208` `removeFromFavourites` | вызывает метод плагина **и** удаляет из внутренней базы |
| Состояние сердечка | `app/statemachine.js` `checkFavourites(state)` после каждого `pushState` | сравнивает `sanitizeUri(state.uri)` с внутренней базой → `emitFavourites({service, uri, favourite})` |
| Что такое `state.uri` для YaM | `statemachine.js` `getState()` в режиме consume | `consumeState.uri` — uri из MPD, т.е. `http://127.0.0.1:<port>/?codec=…&url=…` (HQ) или `https://…/get-mp3/<hash>/<ts><path>` (обычный режим) |

**Вывод:** плагин получает uri, в котором нет идентификатора трека Яндекса. Никакой «магии» на стороне Яндекса — просто потеря идентичности.

---

## 2. Перечень проблем

| # | Проблема | Где | Следствие |
|---|---|---|---|
| P1 | ID трека не сохраняется при добавлении в MPD | `index.js:836-842`, `876-878` (`getTrackUrl` → `addid`) | сердечко не может определить трек; лайк не отправляется |
| P2 | `prefetch()` вызывает `onTrackChanging()` и затирает `current_track` | `index.js:870` | лайк уходит в следующий трек; также ломается radio-feedback (`onEndTrack` для неверного трека) |
| P3 | `track_id` = `trackId:albumId@playlistId` | `playlist.js:31-33` | `trackId:albumId` — невалидный id для `/likes/tracks/add-multiple` |
| P4 | Сердечко = внутренняя база Volumio | `statemachine.js:checkFavourites` | даже успешный лайк не отображается; повторный клик может снять лайк |
| P5 | Нет чтения статуса «уже лайкано» из аккаунта | HEAD: `getLikedTrackIds` удалён | списки не показывают, что уже в «Мне нравится» |
| P6 | `self.uid` может быть `undefined` в момент вызова | `index.js:151-162` | 404/403 на likes endpoint |
| P7 | Нет тостов/строк i18n `LIKE_SENT`, `LIKE_REMOVED`, `LIKE_FAILED` | `i18n/strings_*.json` | пользователь не видит, что произошло |
| P10 | В `previous()` нет `var self = this` — `self` не определён | `index.js:955-958` | ReferenceError в strict mode: «назад» падает, MPD `previous` не вызывается вовсе |
| P11 | `getAlbumArt` использует `nodetools`, который не импортирован | `index.js:1089, 1103` | ReferenceError при запросе albumart |
| P12 | `handleBrowseUri` не знает `yam/track/`, а треки в поиске имеют type `folder` | `index.js:320-347`, `playlist.js:52-71` | клик по треку в результатах поиска → «Unable to browse» |
| P13 | Нет метода `clearAddPlayTracks` (множественного) | отсутствует в `index.js` | ядро вызывает его при перезапуске блока треков (`statemachine.js:333`) → warning, ничего не играет |
| P14 | В proxy.js нет `proxy.on('error')` и таймаута на upstream-запрос | `proxy.js:95-107` | сбой соединения с Яндексом может обрушить процесс плагина |
| P15 | Proxy: AES-CTR IV всегда 0 — при Range/seek счётчик неверен | `proxy.js:20-28` | шум/искажения при seek в HQ (encraw-транспорт) |
| P16 | `getTrackV1` берёт `sorted[0]` без проверки | `track.js:27-29` | TypeError для треков без mp3-варианта |
| P17 | Кэш `self.playlists` никогда не инвалидируется | `index.js:687`, `playlist.js:142` | устаревшие «Мне нравится»/альбомы при повторном browse |
| P18 | `browseMyPlaylists`/`explodeUri` вызывают API без проверки uid | `index.js:609, 994` | ошибка API при неавторизованном аккаунте |
| P19 | Отладочный блок «YaM DEBUG — журнал» в корне навигации | `index.js:410-429` | мусор в пользовательском меню |
| P8 | `previous()` уходит в MPD `previous`, но в плейлисте MPD только `[текущий, prefetch'енный]`, а consume-режим MPD удаляет сыгранные треки | `index.js:955-958`, `prefetch` (`consume 1`, `index.js:893`) | «Назад» всегда играет текущий трек, очередь «съезжает» |
| P9 | Бейдж качества/битрейта/сэмплрейта берётся из MPD, который для HTTP-стримов их не знает | `playlist.js:46-48, 67-69`, mpd `parseTrackInfo` | UI показывает пустые samplerate/bitdepth, trackType — только по расширению URL |

---

## 3. План: лайки (минимальный, не трогает воспроизведение)

### Шаг 1. Карта «URL потока → track id» (главное исправление, ~4 строки)

```js
// в конструкторе yandexMusic()
self.streamTrack = {};   // MPD stream URL -> числовой track id Яндекса

// в clearAddPlayTrack и prefetch, сразу после getTrackUrl(...):
var baseId = track_id.split('@')[0].split(':')[0];
self.streamTrack[data.uri] = baseId;
```

Почему это надёжно: MPD в `playlistinfo` возвращает ровно тот uri, который мы добавили, и именно он попадает в `state.uri`. Карта работает и при gapless-переходе, и после `seek`, и для prefetch — потому что ключом является *фактически играемый* поток, а не «последний запрошенный трек».

### Шаг 2. Резолвер трека

```js
yandexMusic.prototype.resolveTrackId = function (uri) {
    var m = String(uri || '').match(/yam\/track\/([^/?#]+)/);
    if (m) return m[1].split('@')[0].split(':')[0];
    return this.streamTrack[uri] || null;
};
```

Два источника покрывают оба случая: клик по треку в списке/очереди (`yam/track/…`) и сердечко в плеере (URL потока).

### Шаг 3. Отправка лайка — через уже установленную библиотеку

```js
yandexMusic.prototype.addToFavourites = function (data) { return this.setTrackFavourite(data, true); };
yandexMusic.prototype.removeFromFavourites = function (data) { return this.setTrackFavourite(data, false); };

yandexMusic.prototype.setTrackFavourite = function (data, liked) {
    var self = this;
    var trackId = self.resolveTrackId(data && data.uri);
    if (!trackId) {
        self.addDiagnosticLog('favourite: unresolved track', { uri: data && data.uri });
        return libQ.reject(new Error(self.getI18n('LIKE_FAILED')));
    }
    return self.checkUid().then(function () {
        if (!self.uid) throw new Error(self.getI18n('LOGIN_FAILED'));
        // yandex-music-client: POST /users/{uid}/likes/tracks/add-multiple | /remove
        var action = liked ? self.client.tracks.likeTracks : self.client.tracks.removeLikedTracks;
        return action.call(self.client.tracks, self.uid, { 'track-ids': trackId });
    }).then(function () {
        self.addDiagnosticLog('favourite sent', { trackId: trackId, liked: liked });
        self.commandRouter.emitFavourites({ service: 'yam', uri: data.uri, favourite: liked });
        self.commandRouter.pushToastMessage('success', self.getI18n('YAM_ACCOUNT'),
            self.getI18n(liked ? 'LIKE_SENT' : 'LIKE_REMOVED'));
    }).catch(function (err) {
        self.addDiagnosticLog('favourite failed', { message: err && err.message });
        self.commandRouter.pushToastMessage('error', self.getI18n('YAM_ACCOUNT'), self.getI18n('LIKE_FAILED'));
        throw err;
    });
};
```

Заметки:
- `client.tracks.likeTracks` сам ставит нужные заголовки (`Authorization`, `X-Yandex-Music-Client`, form-urlencoded) — меньше шансов получить 403, чем при ручном axios.
- Токен из `token.js` (oauth.mobile.yandex.net) для likes подходит; при `auth: token` из UI — тоже, если токен музыкальный, а не «паспортный».

### Шаг 3.1. Важно: в consume-режиме `state.service = "mpd"` (проверено на устройстве и по исходникам Volumio)

Первый вариант реализации лайков не работал на устройстве: в журнале не было ни `favourite sent`, ни `favourite failed`. Причина не в Яндексе, а в маршрутизации Volumio:

- В consume-режиме `CoreStateMachine::getState()` отдаёт `service: this.consumeState.service`, а `syncState()` заполняет его из состояния MPD (`stateService.service = "mpd"`). `GET /api/v1/getState` подтверждает: `service: "mpd"`, `uri: "http://127.0.0.1:<port>/?codec=..."`.
- Фронтенд шлёт `addToFavourites(playerService.state)`, то есть `service: "mpd"`.
- `PlaylistManager.addToFavourites()` (`app/playlistManager.js`) ищет плагин по `data.service`: `getPlugin('music_service', 'mpd')`, а не `yam`. У MPD-плагина метода `addToFavourites` нет, поэтому core уходит в generic-ветку `commonAddToPlaylist('/data/favourites/', 'favourites', 'mpd', uri)`; для URL потока (`http://...`) она зависает на `mpd lsInfo` — лайк никуда не уходит и ничего не логируется.
- `removeFromFavourites()` устроен так же: `executeOnPlugin('music_service', data.service, 'removeFromFavourites', ...)`, то есть при `service:"mpd"` вызывается MPD-плагин.

Исправление (проверено моками маршрутизации и живым API):

1. В `onStart` вешается мост на экземпляр MPD-плагина (`installMpdBridge`): `addToFavourites`/`removeFromFavourites` для URI, которые резолвятся в трек Яндекса (`streamTrack[uri]` или `yam/track/...`), вызывают `setTrackFavourite`; для остальных URI сохраняется исходное поведение (оригинальный метод или `commonAddToPlaylist`). Там же перехватываются `next`/`previous` (см. раздел 15). В `onStop` мост снимается (`removeMpdBridge`).
2. `streamTrack` (URL потока → числовой id трека) заполняется в `clearAddPlayTrack` и `prefetch`, поэтому URL из `state.uri` резолвится и для prefetch'енного/играющего трека.
3. Сердечко в UI: core после каждого `pushState` вызывает `checkFavourites()` и перетирает сердечко по локальной базе Volumio, поэтому `onPushState` вызывает `refreshCurrentTrackFavourite(state)`: берёт статус из кэша лайков/`favouriteOverride` и через 150 мс после `checkFavourites` эмитит `emitFavourites` с фактическим статусом Яндекса (с проверкой `favouriteRefreshSeq`, чтобы старое событие не перебило новое).
4. `setTrackFavourite` после успеха записывает `favouriteOverride`, сбрасывает кэш `client._yamLikedTrackCache` и кэш треков плейлиста `uid:3`.
5. **Ловушка с промисами:** `kew@0.7` не имеет `.catch` (только `.fail`), а `yandex-music-client` возвращает `CancelablePromise` с `.catch`, но без `.fail`. Нельзя смешивать: `Playlist.getLikedTrackIds` теперь всегда возвращает Kew-promise (`libQ.defer`), а в цепочках от неё используется `.fail`; внутри обёртки клиента — `.then(onFulfilled, onRejected)`. Иначе на кэшированной ветке (или на цепочке `checkUid`) падает `TypeError: ...catch is not a function`.
6. Проверено на живом аккаунте (`uid 335341972`, 8592 лайка): `getLikedTrackIds` парсит `result.library.tracks`, `POST /users/{uid}/likes/tracks/remove` и `/add-multiple` через `axios` с `application/x-www-form-urlencoded` меняют список и восстанавливают его, `mpd.addToFavourites/removeFromFavourites` через мост синхронизируют аккаунт, `markFavouriteStates` верно ставит `favourite`.

### Шаг 4. Сердечко в UI (выбрать один вариант)

- **A. Минимальный (рекомендую для начала):** только `emitFavourites` после успешного лайка (см. выше). Работает до следующего `pushState`, который пересчитывает сердечко из внутренней базы Volumio. Лайк в аккаунте будет правильным, индикация — «плавающей».
- **B. Стабильная индикация:** после лайка добавить поток в избранное Volumio: `self.commandRouter.playListManager.commonAddToPlaylist('/data/favourites/', 'favourites', 'yam', streamUri, title, albumart)` (именно так это делает ядро, когда у сервиса нет своего `addToFavourites`). Минус: в «Избранном» Volumio появятся одноразовые URL потоков, которые позже не воспроизводятся.
- **C. Свой источник истины:** не полагаться на сердечко, а помечать треки в списках (`item.favourite`) по `getLikedTracksIds()` — это восстанавливается из `88d19a3:playlist.js` (`getLikedTrackIds`, `markFavouriteStates`).

Практический компромисс: **A + C**.

### Шаг 5. Проверка (без тестовой инфраструктуры)

1. `curl -s -H "Authorization: Bearer <token>" "https://api.music.yandex.net/users/<uid>/likes/tracks?limit=5"` — убедиться, что endpoint и токен работают.
2. В `addToFavourites` временно `self.logger.info('favourite data', data)` — увидеть, какой uri реально приходит (плеер vs очередь).
3. Поставить лайк на треке из «Моей волны» и из альбома → проверить, что в аккаунте появился именно этот трек (`/likes/tracks`).
4. Проверить gapless: лайкнуть во время воспроизведения, когда следующий трек уже prefetch'ен.

---

## 4. Плейлисты и «дополнительные возможности»

### Что уже есть
- `browseRoot`: «Моя волна» (заголовок), «Собираем для вас», «Новые релизы», «Популярные плейлисты», «Вы недавно слушали», «Ещё плейлисты» — через `landing.getLandingBlocks('personal-playlists,new-releases,new-playlists,play-contexts,playlists')`.
- Радио: `rotor.getRotorStationsDashboard()` + feedback (`trackStarted`, `trackFinished`, `skip`).
- «Мои плейлисты» + «Мне нравится» (`uid:3`).
- Альбомы, артисты, поиск.

### Чего не хватает для parity с веб-клиентом (API уже доступен в `yandex-music-client@0.4.3`)

| Возможность | Метод | Комментарий |
|---|---|---|
| Создать/переименовать/удалить плейлист | `playlists.createPlaylist`, `renamePlaylist`, `deletePlaylist` | нужен раздел UI в `UIConfig.json` |
| Добавить/убрать трек в плейлист | `playlists.changePlaylistTracks` | `new_tracks: [{trackId, albumId}]`, `offset` |
| Скрыть/показать плейлист | `playlists.changePlaylistVisibility` | |
| «Мне нравится» как источник истины | `tracks.getLikedTracksIds` | для `item.favourite` и для сердечка |
| «Не рекомендовать» (дизлайк) | `tracks.removeLikedTracks` / dislikes | опционально |
| Рекомендации треков/артов | `playlists.getRecommendations`, `landing.getChart` | опционально |
| «Собранные мной», «Скачанное», «Диски» | `user.getPlayLists` по `kind` | kind: 1 (пользовательские), 3 (лайки), 5/6/… |

### Порядок (чтобы не сломать работающее)
1. Лайки (шаги 1–5 выше) — это независимый блок, воспроизведение не затрагивается.
2. `markFavouriteStates` в `browsePlaylist`/`browseRadio` — только добавление поля `favourite` к item, ничего не меняет в существующих маршрутах.
3. CRUD плейлистов — отдельная ветка: новые методы `createPlaylist`, `renamePlaylist`, `deletePlaylist`, `removeTrack`; UI-раздел в `UIConfig.json` + i18n строки.
4. Только после этого — новые landing-блоки (chart, «Собранные мной»).

---

## 5. Кнопка «Назад» (previous) — всегда играет текущий трек

Проверенная цепочка (Volumio 3 backend `statemachine.js` + MPD-плагин):

1. **Первое нажатие — это не баг, а стандарт Volumio.** В consume-режиме `CoreStateMachine::previous()` сначала вызывает `thisPlugin.seek(0)` — перезапуск текущего трека. Второй клик в течение 3 с (`previousTrackonPrev`) вызывает `previous()` плагина.
2. **`previous()` плагина → MPD-команда `previous`.** Но плейлист MPD содержит максимум 2 элемента: `[текущий, prefetch'енный следующий]` (`clearAddPlayTrack` = `clear` + `addid`, `prefetch` = `addid`). При этом плагин включает consume-режим MPD (`consume 1`, `index.js:893`), а **в consume-режиме MPD удаляет сыгранные треки из плейлиста**. Значит текущий трек всегда на позиции 0, а MPD `previous` с позиции 0 делает ничего → играет тот же трек.
3. **Настоящая очередь — `stateMachine.playQueue`**, но плагин для previous её не использует. Если в UI включён «Consume mode», ядро удаляет сыгранные элементы из очереди (`statemachine.js:822`) — вернуться назад невозможно даже на уровне ядра.

### Исправление (минимальное)

```js
yandexMusic.prototype.previous = function () {
    var self = this;
    var pos = self.commandRouter.stateMachine.currentPosition;
    if (pos > 0) {
        // play() остановит сервис, выставит currentPosition и вызовет
        // clearAddPlayTrack для элемента очереди — очередь не «съезжает»
        return self.commandRouter.stateMachine.play(pos - 1);
    }
    self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
    return self.mpdPlugin.previous();
};
```

Почему `stateMachine.play(pos - 1)`, а не прямой `clearAddPlayTrack`: `play()` синхронизирует `currentPosition`, поэтому после «назад» следующий трек продолжится из правильной позиции очереди.

### Оговорки

- Gapless на «назад» теряется (stop + clear + addid) — для возврата назад это нормально.
- Первое нажатие по-прежнему перезапускает текущий трек (стандарт Volumio); для перехода назад нужно два нажатия.
- `next()` оставляем как MPD `next` (gapless). Быстрые повторные нажатия next сверх prefetch'енного элемента не работают (в плейлисте MPD только 2 элемента), позиция синхронизируется таймером ядра.
- **Рассинхронизация очереди:** при ручном «next» MPD переходит к треку сразу, а `currentPosition` ядра увеличивается только когда таймер воспроизведения доходит до конца. Если в этот интервал нажать «назад», `play(pos - 1)` может попасть не в тот трек. Исправление выше это уменьшает, но не устраняет полностью.

---

## 6. Бейдж типа трека (mp3/flac, bitrate, samplerate)

Откуда берутся значения в UI (consume-режим, `consumeState` из MPD `getState()`):

| Поле | Источник | Проблема |
|---|---|---|
| `trackType` | расширение `file` из MPD `playlistinfo` (`file.split('.').pop()`, >10 символов → пусто) | работает только через прокси, где URL заканчивается `ext=.flac`/`.mp3`; прямой `get-mp3` без расширения → бейдж пустой |
| `isStreaming` | MPD `Time == 0` | верно для радио |
| `bitrate` | MPD status (для HTTP-стримов обычно 0 → null) | реальный битрейт Яндекса теряется |
| `samplerate`, `bitdepth` | MPD для стримов не сообщает | всегда пустые |

В плагине: `PREFER_PROXY = true` → все стримы идут через прокси, бейдж flac/mp3 уже корректен; `clearAddPlayTrack`/`prefetch` получают `codec`/`bitrate` из `getTrackUrl`, но никуда их не передают; `playlist.js:46-48, 67-69` кладёт в очередь пустые `trackType/samplerate/bitdepth`.

### План

1. В `clearAddPlayTrack`/`prefetch` после `getTrackUrl` писать метаданные в элемент очереди: `track.trackType = data.codec` (flac-mp4 → 'flac'), `track.bitrate = data.bitrate`.
2. В `playlist.js` задать `samplerate: 44100`, `bitdepth: 16` для flac-треков. shortcut: точные глубина/частота известны только после декодирования; повышать, если в аккаунте появятся 24-битные релизы.
3. Опциональный рычаг: `setConsumeUpdateService('mpd', true)` — второй аргумент включает `consumeIgnoreMetadata`, и тогда `consumeState` берёт title/album/uri/samplerate из элемента очереди, а `state.uri` становится `yam/track/<id>` вместо URL потока. Это упрощает резолв лайка (раздел 3) и чинит бейджи. **Риск:** для радио метаданные элемента очереди устаревают (станция меняет треки) — для радио `consumeIgnoreMetadata` нужно оставлять выключенным. Проверить перед внедрением.

---

## 7. Дополнительные исправления из аудита (P10–P19)

| # | Исправление | Размер |
|---|---|---|
| P10 | В `previous()` добавить `var self = this;` — сейчас `self` не определён, в strict mode функция бросает ReferenceError. Делается вместе с исправлением из раздела 5 | 1 строка |
| P11 | `getAlbumArt`: заменить `nodetools.urlEncode` на `encodeURIComponent` (nodetools не импортирован) | 2 строки |
| P12 | `handleBrowseUri`: добавить ветку `yam/track/` (возвращать навигацию с одним треком) ИЛИ менять type треков в поиске на `song` — см. раздел 9 | ~10 строк |
| P13 | Добавить `clearAddPlayTracks(uris)` → `clearAddPlayTrack({uri: uris[0], ...})`; ядро вызывает его при перезапуске блока (`statemachine.js:333`) | 3 строки |
| P14 | `proxy.js`: `proxy.on('error', () => res.end())` + `timeout` на `https.request` — сейчас обрыв соединения с Яндексом может обрушить процесс плагина | 2 строки |
| P15 | Proxy + encraw: IV AES-CTR всегда 0; при Range/seek MPD счётчик должен начинаться со смещения блока. Ограничение зафиксировать комментарием; если seek в HQ нужен — считать IV от offset | small |
| P16 | `getTrackV1`: guard на пустой `sorted` (трек без mp3) | 1 строка |
| P17 | Кэш `self.playlists`: для `kind=3` (лайки) и radio не кэшировать tracks, либо сбрасывать при `initClient` | 2 строки |
| P18 | `browseMyPlaylists`/`explodeUri('yam/myplaylists')`: вызывать после `checkUid()`, при `!uid` возвращать пустую навигацию | 3 строки |
| P19 | Отладочный блок «YaM DEBUG — журнал» в корне (index.js:410-429) — убрать из пользовательской навигации, оставить только в UIConfig | удаление |

---

## 8. «Прыгающие» плейлисты: очередь Volumio vs плейлист MPD

Источник истины для порядка — очередь ядра (`playQueue`). MPD содержит только `[текущий, prefetch'енный следующий]`. Расхождения возникают в четырёх местах:

1. **Ручной next/previous.** MPD переходит на трек сразу, а `currentPosition` ядра увеличивается только когда таймер воспроизведения доходит до конца. В этот интервал следующий prefetch добавляет в MPD не тот трек → сдвиг/дубли. Фикс: `previous()` через очередь (раздел 5).
2. **Двойной prefetch одного трека.** `prefetchDone = true` ставится до реального `addid`; если `getTrackUrl` для prefetch'а вызывается повторно (после сброса `askedForPrefetch`), в MPD добавляются две копии → последовательность сдвигается. Фикс: карта `self.streamTrack` (шаг 1 лайков) одновременно служит guard'ом: перед `addid` проверять, что `data.uri` уже не добавлен.
3. **Радио-добавления в очередь.** `onTrackChanging` (index.js:786) вызывает `addQueueItems` для новых треков станции, даже если `current_track` устарел (P2) и пользователь играет обычный плейлист → в очередь попадают чужие треки в конец. Фикс: добавлять в очередь только если текущий элемент очереди принадлежит той же радио-плейлисте (`uri` начинается с `yam/radio/<id>` / содержит `@<station>`).
4. **Нет `clearAddPlayTracks` (P13).** Ядро при «играть блок» логрует warning и ничего не делает — UI показывает плейлист, а играет то, что уже было в MPD.

Проверка после фикса: воспроизвести плейлист из 10 треков, на 3-м треке нажать next, затем previous — порядок в UI и фактическое воспроизведение должны совпадать (логи: `CURRENT POSITION`, MPD `playlistinfo`).

---

## 9. Поиск и стандартные плейлисты

### Поиск
Было: `client.search.search(text, 0, 'all', false)` → artists/albums/tracks; треки оформлены через `trackToFolder` (type `folder`) → клик пытается открыть `yam/track/...`, а `handleBrowseUri` такой ветки не имеет → ошибка.

Исправлено (раздел 15, п. 10): поиск возвращает массив однородных списков («Лучшее совпадение», «Исполнители», «Альбомы», «Плейлисты», «Треки»), треки — `type:'song'` (клик играет), «Исполнители» включают артистов найденных треков/альбомов (чтобы перейти к исполнителю песни), добавлен раздел плейлистов, поисковые треки кэшируются для explodeUri. `trackToFolder` удалён.

### Стандартные плейлисты
- Блоки лендинга `'playlists'` и `'new-playlists'` уже подключены («Популярные плейлисты», «Ещё плейлисты»).
- Добавить блок `'collections'` (коллекции Яндекса) в `requestedBlocks` — тот же `landingToPlaylist` подходит.
- «Моя волна» сейчас только заголовок без элементов. Сделать её играбельной: треки My Wave доступны как радио-станция (`rotor.getStationTracks('mine')` — проверить точный id) и использовать существующий radio-механизм с feedback.

---

## 10. Что НЕ трогать (риски регрессии)

- `proxy.js` и `ext=.flac` — нужны для Content-Type в MPD и для иконки качества в UI.
- `PREFER_MP3` / `PREFER_PROXY` — обходят GnuTLS/faad проблемы Volumio.
- Семантика `self.current_track` — от неё зависит radio-feedback; вместо её изменения добавляется отдельная `self.streamTrack`.
- `onPushState` / `positionAtPrefetch` — хак для gapless в Volumio 3.
- Формат id `trackId:albumId@playlistId` в uri — он нужен `getTrackV2` (для `albumId`) и `explodeTrack`; менять его нельзя, можно только нормализовать при резолве.

---

## 11. Что осталось непроверенным

- Точный id станции «Моя волна» для `rotor.getStationTracks` (предположительно `mine`) — проверить перед внедрением.
- Точный uri, который отправляет фронтенд при клике на сердечко (плеер vs очередь) — проверить шагом 5.2.
- Работает ли `emitFavourites` из контекста плагина в конкретной версии Volumio (в `88d19a3` использовался, но с `typeof` guard).
- Реальный набор `kind` плейлистов в аккаунте пользователя — проверить через `/users/<uid>/playlists/list`.
- Эффект `setConsumeUpdateService('mpd', true)` (`consumeIgnoreMetadata`) на радио: не «застываются» ли title/albumart станции.
- Синхронизация `currentPosition` ядра с MPD-позицией при ручном next/previous — проверить на живой системе (логи `CURRENT POSITION`).

---

## 12. Результаты проверки Яндекс API (эксперименты, 17.10.2026)

Все проверки делались напрямую против `https://api.music.yandex.net` с OAuth-токеном аккаунта (`uid 335341972`, регион 225). Скрипты проверки — `api-test.js` (в репозитории) и временные скрипты в `/tmp/opencode/ym/`. Токен в репозиторий не попадает: он передаётся только как аргумент командной строки.

### 12.1 Подпись запросов — подтверждена

Из кода официального клиента (бандл Яндекс Музыки):

```
sign = HMAC_SHA256(secretKey, ts + trackId + quality + codecs.join("") + transports.join(""))
ts = Math.floor(Date.now() / 1000)   // секунды, не миллисекунды
```

Секретные ключи по платформам и их статус на `api.music.yandex.net`:

| Клиент | Ключ | Результат |
|---|---|---|
| `YandexMusicDesktopAppWindows/5.25.1` | `kzqU4XhfCaY6B6JTHODeq5` | **200** — работает (его и использует плагин) |
| web | `7tvSmFbyf5hJnIHhCimDDD` | 403 |
| darwin | `uz0zSpaYCLmgk6C7YLdo5F` | 403 |
| linux | `uVNvVMAvdrvjtwN0VlhEt2` | 403 |

Вывод: **подпись в `track.js` правильная**. Ключ и формат соответствуют официальному десктопному клиенту; `ts` в миллисекундах сервер тоже принимает (сервер не проверяет единицу `ts`, только соответствие подписи).

### 12.2 Качество и кодеки

- Качество запроса определяется настройкой аккаунта `productQuality`: `HIGH_QUALITY → lossless`, `BALANCED → nq`, `EFFICIENT → lq`, `PREVIEW → preview`. В UI это «Максимальное» / «Оптимальное» / «Экономичное», хранится в localStorage (`ymPlayerQuality`), а не на сервере.
- Кодеки официального клиента: `flac, aac, he-aac, mp3` для транспорта `raw`; `flac-mp4, aac-mp4, he-aac-mp4` для `encraw`.
- Ответ `get-file-info` содержит `downloadInfo.urls` (массив из 4 адресов) и `downloadInfo.url` (первый из них) — плагин использует `info.url`, это корректно.

### 12.3 FLAC: сервер не отдаёт lossless для этого аккаунта

Проверено ~150 треков (радио «Моя волна», плейлист «Мне нравится» — 8790 треков, плейлист «Тоть», поиск по Radiohead / Queen / Rammstein / Daft Punk / Молчат Дома / Billie Eilish / Linkin Park) с разными комбинациями `quality`, `codecs`, `transports` и разными клиентскими ключами.

| Запрос | Ответ |
|---|---|
| `quality=lossless&codecs=flac,mp3&transports=raw` | `mp3 nq 192` |
| `quality=lossless&codecs=flac&transports=raw` | `mp3 nq 192` или 403 `not-allowed` |
| `quality=lossless&codecs=flac,aac,he-aac,mp3&transports=raw` | `mp3 nq 192` |
| `quality=lossless&codecs=...&transports=encraw` | `mp3 nq 192` / `aac-mp4 nq 192` |
| `quality=hqPlus` | 400 `illegal-argument` (такого значения нет) |
| `GET /tracks/{id}/download-info` | одна запись: `mp3`, `192` |

Практически ни один трек не вернул `codec: "flac"` / `quality: "lossless"`. При этом `/account/status` содержит разрешение `high-quality`, то есть подписка позволяет. Значит **делает выбор сервер**: в текущем каталоге для этих треков lossless-версии нет.

**Что это значит для плагина:** `hq: true` (lossless-запрос) — правильная настройка, она не «ломает» ничего; просто Яндекс возвращает MP3 192. Бейдж качества в UI берётся из фактического кодека ответа, поэтому он честный. Смысла «форсировать» FLAC нет — нужно явно показывать, что реально вернулся MP3 (это уже видно из логов `clearAddPlayTrack {... codec, quality, bitrate ...}`).

### 12.4 Лайки

- `POST /likes?trackId=...` → **404** (`Requested action for /likes was not found`). Правильный путь — `POST /users/{uid}/likes/tracks/add-multiple` (и `/remove`), как в `yandex-music-client`.
- Список лайков доступен как плейлист: `GET /users/{uid}/playlists/3` (kind 3 = «Мне нравится», 8790 треков).
- `self.uid` нужно получать из `/account/status` до вызова лайков (P6).

### 12.5 Рабочие эндпоинты (проверены)

| Эндпоинт | Примечание |
|---|---|
| `GET /account/status` | uid, login, region, permissions |
| `GET /account/settings` | возвращает `{}` |
| `GET /tracks/{id}/download-info` | только mp3 192 |
| `GET /get-file-info` | основной источник кодеков/качества |
| `GET /get-file-info/batch` | работает, один запрос на ~20 треков (удобно для сканеров) |
| `GET /resources/v2/file-info` | альтернативный источник, тот же результат |
| `GET /users/{uid}/playlists/list` | список плейлистов (kind 102 «Распознано», kind 1000 «Тоть») |
| `GET /users/{uid}/playlists/{kind}` | треки плейлиста; `limit`/`offset` игнорируются, возвращается весь список |
| `GET /search?text=…&page=0&type=all&nococrrect=false` | `type=tracks` отдельно → 400 |

`music.yandex.ru` больше не отдаёт JSON по старым путям — там Next.js SPA (HTML).

### 12.6 Ограничения, которые нужно учитывать в коде

1. **Троттлинг.** `get-file-info` при частых запросах отвечает 403 `not-allowed` / `no-rights`. Нужны паузы ~500–1000 мс и повторные попытки; для массовых проверок — `get-file-info/batch`.
2. **Формат `trackId`.** Работает и `albumId:trackId`, и просто `albumId`, и просто `trackId` — но это **разные** треки. Плагин в `getTrackV2` берёт `ids[0]` (albumId), что может давать не тот трек. Резолвить id нужно однозначно: `albums[0].id + ':' + track.id`.
3. **Радио всегда MP3 192** («Моя волна», `@user:onyourwave`) — lossless для радио не существует, это не баг плагина.

### 12.7 Гипотеза «FLAC заменили на flac-mp4 и шифрование потока» — проверена

| Что утверждается | Что показала проверка |
|---|---|
| `flac-mp4` — новый формат выдачи вместо FLAC | `flac-mp4` есть в списке кодеков официального клиента (для транспорта `encraw`), но сервер **ни разу** его не вернул: `codecs=flac-mp4&transports=encraw` → `mp3 nq 192`. Значит дело не в контейнере, а в отсутствии lossless-версии у трека |
| Поток стал шифрованным | Верно для транспорта `encraw`: первые 64 байта ответа — случайные (HTTP 206, `content-type` пустой), это AES-128-CTR, и `proxy.js` плагина его расшифровывает. Для `raw` поток не шифрован: первые байты `ff fb b0 44…` — обычный MP3-фрейм |
| Причина — авария инфраструктуры Яндекса | В ответах нет признаков сбоя: запросы проходят (200), URL ведут на `strm*.strm.yandex.net/music-v2/raw/…`, качество стабильно `nq`. 403 `not-allowed` появляется только при частых запросах (троттлинг), а не как массовое отключение |

Риск на будущее: если сервер начнёт отдавать `flac-mp4`, текущий `track.js` назначает такому потоку `ext = '.flac'`, и MPD выберет декодер FLAC для MP4-контейнера → ошибка воспроизведения. Если это появится, для `flac-mp4` нужен отдельный путь (декодер ffmpeg) либо запрос только `raw` + `flac`.

---

## 15. Переработка слежения за воспроизведением и жанры (20.12.2026)

Причина переделки: при потоке `flac-mp4` через прокси URL приходит из `get-file-info` асинхронно, а MPD в consume-режиме отдаёт состояние с `service: "mpd"` и URL прокси. Старая логика одновременно (а) меняла `current_track` в `prefetch` (P2), (б) не имела защиты от гонок `clearAddPlayTrack`/`prefetch`, (в) полагалась на `mpdPlaylistCount` в `next()`, (г) не перехватывала `next`/`previous` у MPD-плагина. Итог: порядок очереди и играющий трек расходились, лайк уходил/не уходил не тому треку, «назад» не работал.

Что сделано:

1. **Единый источник истины — core queue + фактический `state.uri`.** `syncPlayingTrack(state)` в `onPushState` резолвит реально играющий трек: по `trackInfo[state.uri]` (поток) или по `yam/track/<id>` (переходное состояние). Только здесь меняется `self.current_track`; `prefetch` больше никогда не перезаписывает текущий трек. `trackInfo` хранит снимок трека (id, playlist_id, title, duration, streamUri) по URL потока и по queue-uri.
2. **Эпохи и гонки.** `playSeq` увеличивается в `clearAddPlayTrack` и при реальной смене трека (`syncPlayingTrack`). Асинхронные `getTrackUrl` в `clearAddPlayTrack`/`prefetch` проверяют свой `seq` перед каждым MPD-действием (`addid`, теги, `consume`, `play`) — устаревший ответ молча отбрасывается и не добавляет чужой поток в MPD. `prefetch` дедуплицируется одним слотом (`prefetched`/`prefetchInFlight`); повторный вызов для уже prefetch'енного трека не делает второй `addid`. Это устраняет «сдвиг» порядка при быстром next/previous и медленном `get-file-info`. **Важно:** `syncPlayingTrack` реагирует только на `state.status === 'play'/'pause'`. Core pushState при `stop`/очистке очереди тоже содержит uri элемента очереди (иногда уже нового); если принять его за смену трека, `playSeq++` отменяет ещё не завершившийся `clearAddPlayTrack` — трек не запускается, пока не нажать Play вручную. Это проверять моком: stop-pushState во время `getTrackUrl` не должен отменять добавление.
3. **next/previous в consume-режиме.** Core маршрутизирует `next`/`previous` on `consumeState.service` = `"mpd"`, поэтому мост MPD-плагина для YaM-потока вызывает `self.next()`/`self.previous()`. `next()` всегда `stateMachine.play(currentPosition + 1)` (позиция очереди остаётся синхронной с UI), `previous()` — `stateMachine.play(currentPosition - 1)`, на первой позиции — `mpdPlugin.seek(0)`. Первый клик «назад» по-прежнему рестартит трек (стандарт Volumio), второй в течение 3 с уходит в очередь.
4. **Радио.** Фидбек `trackFinished`/`skip`/`trackStarted` и пополнение очереди привязаны к фактической смене играющего трека (а не к `prefetch`). Пополнение только при остатке < 5 треков той же станции в очереди, с блокировкой `radioRefillInFlight` на время запроса и повторной проверкой станции после ответа; новые треки добавляются одним `addQueueItems` в порядке ответа. Ушли дубли и чужие треки в конце очереди.
5. **Лайки.** Мост `addToFavourites`/`removeFromFavourites` + `refreshCurrentTrackFavourite` после `pushState` (см. 3.1); `streamTrack`/`trackInfo` теперь наполняются и для фактического потока, и для prefetch, поэтому сердечко в состоянии `service:"mpd"` стабильно синхронизируется с аккаунтом. Проверено на живом аккаунте: unlike/like меняют `/users/{uid}/likes/tracks`, сердечко обновляется.
6. **Жанры и плейлисты.** В корне на второй позиции (сразу после радио/«Мои плейлисты») добавлен раздел «Жанры» (`MY_GENRES`) с `availableListViews: ["grid"]` — Volumio принудительно рисует его плитками (см. `canShowGridView` во фронтенде Volumio: если массив ровно `["grid"]`, grid включается независимо от настройки списка). `fillGenreList` берёт `client.default.getGenres()` → до 34 жанров (кроме `all`), `genreToFolder` с обложкой; пустые секции корня отфильтровываются перед ответом. Маршрут `yam/genre/<id>` → `client.tags.getPlaylistsIdsByTag(id)` (до 40 id) → `client.playlists.getPlaylistsByIds({playlistIds})` → `result.playlists` маппится через `landingToPlaylist`. Чужие плейлисты (`uid:kind`) корректно открываются через `GET /users/{userId}/playlists/{kind}` (проверено на `103372440:2440`, `139954184:2233`); `fetchPlaylist` теперь берёт `title` из ответа API.
7. **Большие плейлисты (`Мне нравится` и т.п.): пагинация.** Полный `GET /users/{uid}/playlists/3` возвращает 8857 треков и ~22 МБ JSON; после маппинга ответ в UI всё равно содержал тысячи DOM-элементов, и Volumio (Angular) показывал только первые видимые строки и не прокручивался. Решение: `Playlist.fetchPlaylistIndex()` использует `?rich-tracks=false` (1.1 МБ, короткие `{id, albumId}`), а `Playlist.fetchPage(page)` берёт по 100 коротких id и добирает полные треки одним `client.tracks.getTracks({'track-ids': [...]})` (~40 КБ ответа на страницу). `browsePlaylist(playlist_id, page)` возвращает 100 песен + элемент `type:'folder'` «Показать ещё (следующие N)» с uri `yam/playlist/<id>/<page+1>`; `handleBrowseUri` парсит `^(id)(/<page>)?$`. `explodeTrack` fallback исправлен (`'track-ids'` вместо `'track_ids'`, сохраняет `@playlist` в uri), поэтому песни со страниц играют без полного `p.tracks`. При лайке/анлайке у плейлиста `uid:3` сбрасываются и `tracks`, и `shortTracks`.
8. **Радиостанции (плитки «Моя волна», «Джаз», «Поп», «Рок»):** `getStationTracks` отдаёт только 5 треков за вызов; последовательные вызовы с `queue` дают сильные пересечения (у жанровых станций пул ~17–20 треков). Для страницы станции `Playlist.fetchRadioPool(10)` делает 10 параллельных запросов (без `queue`), `ingestStationResponses` мержит и дедуплицирует треки по `uri`; за ~0.8–1 с получается 20 треков для жанров и 43 для «Моей волны» — список прокручивается и выбирается. `fetchRadio` для refill очереди остаётся одиночным (1 батч), `runRadioStarted` отправляет `radioStarted` один раз на сессию (раньше отправлялся перед каждым батчем и замедлял/сбрасывал выдачу). `fetchRadioPage`/пагинация станций удалены как не нужные после пула.
9. **Кастомизация главного экрана:** раздел `MY_HOME` («Мой экран») теперь собирается из фиксированных плиток «Мои плейлисты» + «Моя волна», закреплённых плиток (`homeTiles` в config, JSON-массив снимков элементов) и плитки «Настроить плитки» (`yam/customize`). По умолчанию закреплены радиостанции `yam/radio/genre:jazz`, `:pop`, `:allrock` (как раньше), но их можно убрать. Страница `yam/customize` строит списки из `self.homeCatalog` (радио, жанры, популярные плейлисты, новые релизы, «Собираем для вас», «Вы недавно слушали»); нажатие на элемент вызывает `yam/customize/toggle/<encoded-uri>`: добавляет/убирает плитку, сохраняет `homeTiles`, показывает тост и возвращает обновлённую страницу с `saveInBrowsingHistory:false`. Фиксированные «Мои плейлисты»/«Моя волна» защищены от удаления. На странице сверху есть раздел «Готово» с пунктом «Готово — вернуться на главный экран» (`yam`) для немедленного выхода и обновления без старого снимка истории UI; `browseCache.del('root')` тоже сбрасывается. Каталог `self.homeCatalog` заполняется в `listRoot` из landing/rotor/genres; при прямом заходе `ensureHomeCatalog` вызывает `listRoot`.
10. **Поиск композиций.** Плагин возвращает из `_search` **массив однородных списков** (как MPD-плагин), а не один плоский список с заголовками: «Лучшее совпадение», «Исполнители», «Альбомы», «Плейлисты», «Треки». Причина: Volumio при клике на песню передаёт в `playItemsList` весь список `items`; если в нём смешаны песни, исполнители и альбомы, core пытается добавить в очередь/раскрыть все элементы с `uri`, и воспроизведение/индексы ломаются. Теперь треки — `type:'song'` (клик играет), остальные разделы однородны; `best` обрабатывает `artist/album/track/playlist`. В раздел «Исполнители» добавляются не только `artists.results`, но и артисты из `best`, найденных треков и альбомов (до 25, лучшие первыми) — иначе при поиске песни исполнитель (например, «Сектор Газа» для «Вой на луну») отсутствовал в результатах и перейти к нему было нельзя. `artistToArtist` получил fallback-иконку `icons/artist.png`. Поисковые треки кэшируются в `knownTrackItems` (cap 500), чтобы `explodeUri` при клике не делал по API-запросу на каждый трек; `Playlist.trackToSong` пишет `trackByUri` (cap по объекту плейлиста), а `explodeTrack` сначала ищет там — песни из постраничных плейлистов играют без API-фолбэка. Добавлен раздел «Плейлисты» из `playlists.results`.
11. **Ловушки промисов (повторно):** `kew` — `.fail`/`.then(ok, err)`, `CancelablePromise` — `.catch`/`.then(ok, err)`. Для асинхронных хелперов, возвращающих смешанные промисы (`refillRadio`, фидбек радио), используется `.then(null, err)`; `getLikedTrackIds` всегда возвращает Kew.
12. **Карточки и лайки альбомов/исполнителей.** `browseAlbum`/`browseArtist` возвращают `navigation.info` типа `album`/`artist` (заголовок, исполнитель, обложка, год/жанр/длительность у альбома), список действий с переключателем лайка (`yam/like/album/<id>`, `yam/like/artist/<id>`), исполнителей альбома с прямыми ссылками `yam/artist/<id>` и треки/альбомы. Лайки идут в `GET /users/{uid}/likes/albums|artists` (кэш 60 с) и `POST .../add-multiple`/`.../remove` с `albumIds`/`artistIds`; после переключения кэш сбрасывается, карточка перерисовывается (`saveInBrowsingHistory:false`) с новым состоянием кнопки и тостом. `fetchAlbum` сохраняет `self.album` и суммарную длительность, `fetchArtist` — `self.artist`; `Playlist.albumInfo()`/`artistInfo()` формируют `navigation.info`. Проверено на живом аккаунте: карточки альбома (`3059438`) и исполнителя (`41075`), переход из альбома к исполнителю, toggle лайка альбома (`24891066`) и исполнителя (`25865146`) с восстановлением.

Проверка после изменений: `node --check`, моки гонок `clearAddPlayTrack`/`prefetch`, дедупликации, stale-эпохи, радио-фидбека/лимита/лука, моста next/previous, живые проверки с токеном: `listRoot` (радио/рекомендации/34 жанра), `browseGenre('pop')` (25 плейлистов), фетч плейлиста (`Громкие новинки: поп`, 80 треков), лайк/анлайк через MPD-хук с восстановлением, карточки/лайки альбомов и исполнителей.

---

## 13. Что уже сделано (достижения)

| Коммит | Что |
|---|---|
| `176ba28` | лог в файл `yam-diagnostic.log`, снимки плейлиста MPD, фикс `self` в `previous()` (P10), удаление отладочного блока из навигации (P19) |
| `b5508cb`, `ce6ec16`, `07e2fa1` | дополнительные логи |
| `533cf4a` | навигация |
| `a63fe73` | `next`/`previous` через очередь ядра: `previous()` = `stateMachine.play(pos-1)`, `next()` = MPD только если в плейлисте MPD больше одного элемента (gapless-prefetch), иначе `stateMachine.play(pos+1)`; корректный разбор `playlistinfo` (объект/массив/ошибка); `clearAddPlayTrack` логирует `{track, codec, bitrate, quality, ext}` |
| `c8859f6` | `hq: true` по умолчанию в `config.json` (lossless-запрос по умолчанию) |
| `dbc1835` | длина очереди через `stateMachine.getQueue()` |
| — | `track.js` возвращает `quality` и `ext`; README: раздел «Логи и диагностика»; `api-test.js` — диагностика API на stdlib `fetch` |
| — | лайки (раздел 3): карта `streamTrack` (URL потока → id трека) заполняется в `clearAddPlayTrack`/`prefetch`, `addToFavourites`/`removeFromFavourites` ходят в `/users/{uid}/likes/tracks/add-multiple` и `/remove`, `emitFavourites` обновляет сердечко, `emit`/тосты i18n, `markFavouriteStates` помечает треки в плейлистах/альбомах/радио/поиске |

Подтверждённые факты, которые сняли ложные гипотезы:

- «Прыгающие» плейлисты — не проблема Яндекса, а расхождение между очередью ядра и плейлистом MPD (MPD всегда содержит 1–2 элемента).
- Первый «назад» в consume-режиме перезапускает текущий трек — это стандартное поведение Volumio (`CoreStateMachine::previous()` → `seek(0)`), а не баг YaM.
- Причина MP3 вместо FLAC — не подпись запроса и не ключ, а ответ сервера (см. 12.3).

---

## 14. Отложено: сделать «как официальный клиент»

Повторить проверку через несколько дней (возможно, это временный сбой): `node api-test.js <токен>` и пакетный сканер `get-file-info/batch` по 20–50 трекам из «Мне нравится». Если появится `codec: "flac"` или `"flac-mp4"` — сразу адаптировать плагин.

Что брать из официального клиента (код извлечён из его бандла, раздел 12.1–12.2):

1. **Качество не хардкодить**, а брать из аккаунта: `productQuality` → `lossless` / `nq` / `lq`. В плагине это уже есть как `hq` в `config.json`.
2. **Кодеки по транспорту**: `raw` → `flac,aac,he-aac,mp3`; `encraw` → `flac-mp4,aac-mp4,he-aac-mp4`. Сейчас `track.js` всегда просит `raw`.
3. **Транспорт**: `raw` для обычных треков, `encraw` — только если сервер вернул `encraw` (тогда нужна расшифровка AES-128-CTR, она в `proxy.js` есть, но IV всегда 0 — см. P15).
4. **Паузы и ретраи**: 403 `not-allowed` — это троттлинг, а не отказ в качестве. Нужны 500–1000 мс между запросами и 1–2 повторные попытки.
5. **Если появится `flac-mp4`**: MPD не декодирует MP4-контейнер FLAC-декодером — нужен ffmpeg-путь в прокси или отказ от `flac-mp4` в пользу `flac` + `raw`.

Как посмотреть запрос официального клиента своими руками: в браузере (music.yandex.ru) DevTools → Network → `get-file-info` — там видны `ts`, `quality`, `codecs`, `transports`, `sign` и фактический ответ.

### 14.1 `flac-mp4` — сколько работы на самом деле

Хорошая новость: **транскодировать ничего не нужно**. MPD Volumio содержит декодер ffmpeg (`src/decoder/plugins/FfmpegDecoderPlugin.cxx` в volumio-mpd), который регистрирует MIME `audio/mp4`, `audio/m4a`, `audio/flac` и умеет читать HTTP-поток через собственный `FfmpegIo`. FFmpeg разбирает FLAC внутри MP4. Плюс `proxy.js` уже ставит `content-type: audio/mp4` для `codec=flac-mp4` — заготовка автора форка на месте.

Минимальный путь (транспорт `raw`, ~10 строк в `track.js`):

1. Не давать URL для `flac-mp4` расширение `.flac` (сейчас `ext = '.flac'`) — MPD по суффиксу сначала попробует FLAC-декодер, он упадёт на MP4 и только потом перейдёт к ffmpeg. Правильно: `ext = '.mp4'` + `content-type: audio/mp4`.
2. Бейдж качества в UI ставить вручную (`track.trackType = 'flac'` в элементе очереди), потому что MPD по MP4-потоку его не даст.

Что действительно сложно:

| Проблема | Следствие |
|---|---|
| `encraw` + AES-128-CTR с IV = 0 (`proxy.js:20-28`) | любое seek/Range MPD даёт неверный счётчик CTR → мусор в потоке. Для MP4 это критично: демуксу нужен `moov` (если он в конце файла) |
| Декодер ffmpeg в MPD **не поддерживает gapless** (нет `begin_gapless`/`end_gapless`) | gapless-переходы между треками теряются — это прямо противоречит разделу «Что НЕ трогать» |
| Сервер сейчас **ни разу** не вернул `flac-mp4` (все ответы — `mp3 nq 192`) | реализация «впустую», пока не появится реальный ответ с этим кодеком |

Оценка: happy path (raw + flac-mp4) — 10–15 строк и тест на живом треке. Корректная работа seek при `encraw` — отдельная задача (IV от смещения блока, P15). Делать сейчас не имеет смысла: сначала надо поймать трек, где Яндекс реально отдаёт `flac-mp4`.

**Итог теста (17.10.2026, токен аккаунта 335341972):** `flac-mp4` получить **нельзя**. 15 треков из «Мне нравится» × 6 комбинаций кодеков/транспортов (`flac,mp3` / `flac-mp4,aac-mp4,he-aac-mp4` / полный набор × `raw`/`encraw`, `quality=lossless`) — ответы только `mp3/nq/192` (10/15) и `aac-mp4/nq/192` (1/15); `flac` и `flac-mp4` не появились ни разу. 403 `not-allowed` — троттлинг, а не отказ в кодеке. Проверка повторена пакетным `get-file-info/batch` — та же картина.

Побочный, но полезный вывод: поток `encraw` после расшифровки AES-128-CTR (IV = 0, ключ из `downloadInfo.key`) — **настоящий прогрессивный MP4** (`0000001c ftyp isom`), `moov` в начале, внутри AAC LC 44.1 kHz stereo. FFmpeg разбирает его по первым 200 КБ, то есть MPD-декодер ffmpeg справится без seek. Скрипт: `node api-test.js <токен>` (раздел 6).

Причина отсутствия lossless, вероятнее всего, не сбой, а подписка: в `/account/status`Subscription = `productId: "falllback_id"`, `price: 0.0` (нулевой «фолбэк»), при этом разрешение `high-quality` есть. Проверить это можно только на аккаунте с реальной платной подпиской.

**Обновление 17.10.2026:** подписка у аккаунта платная, поэтому версия про «фолбэк» не подтверждается. В стороннем плагине (Satur) FLAC работал около недели назад — значит вероятен временный сбой на стороне Яндекса. Дополнительное подтверждение, что запрос составлен правильно: официальный веб-клиент для десктопных браузеров (`chunk_ee38c5cf.js`, функция выбора кодеков) использует ровно `transport=encraw`, `codecs=flac,aac,he-aac,mp3,flac-mp4,aac-mp4,he-aac-mp4` — тот же набор, что тестировался. iOS Safari ≥18: `encraw` + `mp3,aac,he-aac,aac-mp4,he-aac-mp4` (FLAC нет никогда); iOS Safari <18: `raw` + только `mp3`; macOS Safari ≥18: `encraw` + `mp3,aac,he-aac,aac-mp4,he-aac-mp4`.

Решение: ничего не менять в плагине, подождать восстановления выдачи lossless и перепроверить `node api-test.js <токен>` (раздел 6).

---

## 16. Перенесено из README (технические детали)

README теперь ориентирован на обычного пользователя (установка/обновление через git, вход в Яндекс по паролю или токену, настройки, использование). Ниже — прежние технические разделы README.

### 16.1. Логи и диагностика

1. **В веб-интерфейсе Volumio**: **Plugins → Installed plugins → YaM → настройки → Диагностика → Журнал YaM** — последние 100 строк журнала.
2. **Файл на устройстве** (по SSH, пользователь `volumio`): плагин установлен в `/data/plugins/music_service/yam`, журнал пишется в `yam-diagnostic.log`:

```sh
tail -f /data/plugins/music_service/yam/yam-diagnostic.log
grep 'YaM diagnostics' /data/plugins/music_service/yam/yam-diagnostic.log
```

Файл появляется после первой записи и обрезается, когда превышает 200 КБ.

3. **Общий лог Volumio**, куда попадают сообщения плагина:

```sh
sudo journalctl -u volumio -f
sudo journalctl -u volumio --since "10 min ago" | grep YaM
```

В журнале видны запросы к Яндекс Музыке, снимок очереди MPD, добавление треков в очередь, `prefetch`, `pushState`, `next`/`previous`, `playing track`, `favourite sent`, `radio queue add` — этого достаточно, чтобы разобраться с плейлистами, лайками и очередью.

### 16.2. Качество звука: технические детали

Параметр **High quality** (`hq`, включён по умолчанию) заставляет плагин запрашивать `quality=lossless` с кодеками `flac,mp3,flac-mp4` через `get-file-info` с подписью официального десктопного клиента. Какой кодек реально вернулся, видно в журнале:

```
clearAddPlayTrack {"track":"34149522:4192590@user:onyourwave","codec":"flac-mp4","bitrate":0,"quality":"lossless","ext":".flac"}
```

Текущая картина (проверено на живом аккаунте, 20.12.2026):

- Яндекс для большинства треков отдаёт `flac-mp4` — FLAC в прогрессивном MP4-контейнере (`ftyp isom`, ffprobe: `codec_name=flac`, 44.1/48 kHz, stereo, 24 bit); плагин проксирует его с `Content-Type: audio/mp4` и `ext=.flac` для бейджа/трекинга. В плеер идёт настоящий lossless FLAC.
- Для части треков сервер при том же запросе возвращает `mp3` 320 kbps — это решение сервера (lossless-версии для трека нет), плагин играет и логирует фактический кодек.
- Радио («Моя волна» и др.) всегда отдаёт поток в лучшем доступном для станции качестве; lossless для радио не гарантируется.
- `transport=encraw` шифруется AES-128-CTR (`proxy.js`), но текущие ответы идут `transport=raw` с пустым `key`; для raw прокси не меняет байты потока.
- Проверка кодеков без плагина: `node api-test.js <токен>` (раздел 6 выводит кодеки для 15 треков из «Мне нравится»).
- Долгая история экспериментов с FLAC (17.10.2026) — раздел 12: тогда сервер временно не отдавал lossless; сейчас `flac-mp4` возвращается.

### 16.3. Что изменено (технический changelog из README)

- **`next`/`previous`** работают через очередь ядра Volumio: «вперёд» — `stateMachine.play(pos + 1)`, «назад» — `stateMachine.play(pos - 1)` (первый клик «назад» перезапускает текущий трек — стандарт Volumio, второй в течение 3 с идёт на предыдущий). В consume-режиме core адресует эти команды MPD-плагину, поэтому для YaM-потоков они перехватываются мостом. Автоматический gapless-переход по-прежнему идёт через prefetch.
- **Высокое качество включено по умолчанию** (`hq: true` в `config.json`).
- **Диагностика**: журнал пишется в `yam-diagnostic.log`, добавлены снимки плейлиста MPD и запись фактического кодека/битрейта/качества при добавлении трека.
- **Исправлен разбор `playlistinfo`** (MPD может вернуть объект вместо массива) и `self` в `previous()`.
- **Лайки синхронизируются с аккаунтом Яндекс Музыки**: плагин хранит соответствие «URL потока → id трека», поэтому сердечко в плеере и в очереди ставит или снимает лайк у правильного трека (а не у prefetch'енного следующего). В consume-режиме Volumio отдаёт состояние с `service: "mpd"`, поэтому для своих потоков плагин перехватывает вызовы избранного у MPD-плагина; после `pushState` статус сердечка берётся из аккаунта Яндекса. После успешного действия показывается уведомление, а в списках (плейлисты, альбомы, радио, поиск) треки помечаются по данным аккаунта.
- **Переработано слежение за воспроизведением и очередью**: текущий трек определяется по фактическому `state.uri` (поток или `yam/track/...`), `prefetch` не меняет текущий трек, асинхронные ответы `get-file-info`/`prefetch` защищены эпохами от устаревших добавлений в MPD, `next`/`previous` в consume-режиме идут через очередь ядра (через мост MPD-плагина), а радио пополняет очередь по остатку треков без дублей и чужих треков.
- **Жанры и плейлисты**: в корне на второй позиции выводятся плитки жанров (34 жанра, `availableListViews: ["grid"]`); внутри жанра — подборки плейлистов Яндекса. Рекомендации и популярные плейлисты остаются в корневых разделах.
- **Большие плейлисты постранично**: плейлист открывается по 100 треков, в конце — «Показать ещё (следующие 100)» (см. раздел 15, п. 7).
- **Радиостанции списком**: «Моя волна», «Джаз», «Поп», «Рок» показывают 20–40+ уникальных треков из параллельных батчей rotor (см. раздел 15, п. 8).
- **Настройка плиток главного экрана**: «Мой экран» из фиксированных «Мои плейлисты» + «Моя волна», закреплённых плиток (`homeTiles` в `config.json`) и плитки «Настроить плитки» (`yam/customize`); выход — «Готово — вернуться на главный экран» (см. раздел 15, п. 9).

### 16.4. Разработка

Исходники плагина находятся в корне репозитория. Перед установкой после изменений используйте `volumio plugin install` или `volumio plugin update` на устройстве Volumio.
