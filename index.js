'use strict';

var libQ = require('kew');
var fs=require('fs-extra');
var config = new (require('v-conf'))();
var exec = require('child_process').exec;
var execSync = require('child_process').execSync;
var clientApi = require('yandex-music-client').YandexMusicClient;
var querystring = require('querystring');
var axios = require('axios');
var NodeCache = require('node-cache');
var getToken = require('./token.js');
var getTrackUrl = require('./track.js');
var playlist = require('./playlist.js');
var proxy = require('./proxy.js');
var util = require('util');

module.exports = yandexMusic;

function yandexMusic(context) {
    var self = this;

    self.context = context;
    self.commandRouter = self.context.coreCommand;
    self.logger = self.context.logger;
    self.configManager = self.context.configManager;

    // We use a caching manager to speed up the presentation of root page
    self.browseCache = new NodeCache({ stdTTL: 3600, checkperiod: 120 });

    self.titles = {};
    self.playlists = {};
    self.diagnosticLog = [];
    self.mpdPlaylistCount = 0;
    self.logPath = __dirname + '/yam-diagnostic.log';
    self.current_track = false;
    self.positionAtPrefetch = -1;
    // MPD stream URL -> numeric Yandex track id. Volumio sends the stream URL
    // as state.uri, so this restores the track identity for likes.
    self.streamTrack = {};
    // Queue uri / stream URL -> track snapshot. Whoever actually starts
    // playing (state.uri) becomes current_track; prefetch never changes it.
    self.trackInfo = {};
    self.playSeq = 0;
    self.prefetched = null;
    self.prefetchInFlight = null;
    self.radioRefillInFlight = '';
    self.lastPlaybackState = null;
    self.genreTitles = {};
    self.homeCatalog = null;
    self.knownTrackItems = {};
    self.likedAlbumsCache = null;
    self.likedArtistsCache = null;
    self.favouriteOverride = null;
    self.favouriteRefreshSeq = 0;

    self.proxy = new proxy(self.logger);
}

yandexMusic.prototype.onVolumioStart = function()
{
    var self = this;
    var configFile = self.commandRouter.pluginManager.getConfigurationFile(this.context,'config.json');
    self.config = new (require('v-conf'))();
    self.config.loadFile(configFile);
    self.loadI18n();

    self.titles['user:onyourwave'] = self.getI18n('MY_WAVE');

    return libQ.resolve();
}

yandexMusic.prototype.onStart = function() {
    var self = this;

    self.addToBrowseSources();
    self.mpdPlugin = self.commandRouter.pluginManager.getPlugin('music_service', 'mpd');
    self.installMpdBridge();

    self.commandRouter.addCallback('volumioPushState', self.onPushState.bind(self));

    self.initClient();

    self.hq = !!self.config.get('hq');
    if (self.hq) {
        return self.proxy.start().then(function () {
            return libQ.resolve();
        }).fail(function (err) {
            self.logger.error('Unable to start YaM proxy', err);
            return libQ.resolve();
        });
    }

    return libQ.resolve();
};

yandexMusic.prototype.onStop = function() {
    var self = this;

    self.removeFromBrowseSources();
    self.removeMpdBridge();

    self.proxy.stop();

    return libQ.resolve();
};

yandexMusic.prototype.loadI18n = function () {
    var self = this;
    try {
        var language_code = this.commandRouter.sharedVars.get('language_code');
        self.i18n=fs.readJsonSync(__dirname+'/i18n/strings_'+language_code+".json");
    } catch(e) {
        self.i18n=fs.readJsonSync(__dirname+'/i18n/strings_en.json');
    }
    self.i18nDefaults=fs.readJsonSync(__dirname+'/i18n/strings_en.json');
};

yandexMusic.prototype.getI18n = function (key) {
    var self = this;
    if (key.indexOf('.') > 0) {
        var mainKey = key.split('.')[0];
        var secKey = key.split('.')[1];
        if (self.i18n[mainKey][secKey] !== undefined) {
            return self.i18n[mainKey][secKey];
        } else {
            return self.i18nDefaults[mainKey][secKey];
        }
    } else {
        if (self.i18n[key] !== undefined) {
            return self.i18n[key];
        } else {
            return self.i18nDefaults[key];
        }
    }
};

yandexMusic.prototype.addDiagnosticLog = function (message, details) {
    var line = new Date().toISOString() + ' ' + message;
    if (details !== undefined) {
        try {
            line += ' ' + JSON.stringify(details);
        } catch (e) {
            line += ' [details could not be serialized]';
        }
    }
    // Avoid unexpectedly large Volumio browse responses.
    if (line.length > 700) line = line.substring(0, 697) + '...';
    this.diagnosticLog.push(line);
    if (this.diagnosticLog.length > 100) this.diagnosticLog.shift();
    this.logger.info('[YaM diagnostics] ' + line);
    // shortcut: rotate at 200 KB; upgrade to a proper log rotation if needed.
    try {
        if (fs.existsSync(this.logPath) && fs.statSync(this.logPath).size > 200000) {
            fs.writeFileSync(this.logPath, fs.readFileSync(this.logPath, 'utf8').slice(-100000));
        }
        fs.appendFileSync(this.logPath, line + '\n');
    } catch (e) {
        // logging must never break playback
    }
};

// Snapshot of the MPD playlist — the key evidence for "jumping playlists".
yandexMusic.prototype.logMpdPlaylist = function () {
    var self = this;
    return self.mpdPlugin.sendMpdCommand('playlistinfo', [])
        .then(function (resp) {
            // mpd client returns one object for a single-item playlist, an array otherwise.
            var list = Array.isArray(resp) ? resp : (resp && resp.file ? [resp] : []);
            self.mpdPlaylistCount = list.length;
            self.addDiagnosticLog('mpd playlist', {
                count: list.length,
                items: list.map(function (x) { return (x.Pos || x.Id) + ': ' + (x.Artist || '') + ' - ' + (x.Title || ''); })
            });
        })
        .fail(function (err) {
            self.addDiagnosticLog('mpd playlist snapshot failed', { error: String(err) });
        });
};

yandexMusic.prototype.initClient = function() {
    var self = this;

    self.uid = undefined;
    self.playlists = {};
    self.streamTrack = {};
    self.trackInfo = {};
    self.prefetched = null;
    self.prefetchInFlight = null;
    self.radioRefillInFlight = '';
    self.likedAlbumsCache = null;
    self.likedArtistsCache = null;
    self.playSeq++;
    if (self.client) delete self.client._yamLikedTrackCache;
    self.browseCache.del('root');

    self.client = new clientApi({
        BASE: 'https://api.music.yandex.net:443',
        HEADERS: {
            'Authorization': 'OAuth ' + self.config.get('token', 'none'),
            'Accept-Language': self.commandRouter.sharedVars.get('language_code'),
            'X-Yandex-Music-Client': 'YandexMusicDesktopAppWindows/5.25.1',
        }
    });

    self.checkUid();
};

yandexMusic.prototype.checkUid = function() {
    var defer = libQ.defer();
    var self = this;

    if (self.uid === undefined) {
        self.client.account.getAccountStatus().then(function (resp) {
            self.uid = resp.result.account.uid;
            defer.resolve(self.uid);
        }).catch(function (err) {
            if (err && err.status == 401) {
                // Invalid token
                self.uid = false;
                defer.resolve(self.uid);
            } else {
                // Network problem
                defer.reject(new Error());
            }
        });
    } else {
        defer.resolve(self.uid);
    }

    return defer.promise;
};

// Configuration Methods -----------------------------------------------------------------------------

yandexMusic.prototype.getUIConfig = function() {
    var defer = libQ.defer();
    var self = this;

    var lang_code = this.commandRouter.sharedVars.get('language_code');

    self.commandRouter.i18nJson(__dirname+'/i18n/strings_'+lang_code+'.json',
        __dirname+'/i18n/strings_en.json',
        __dirname + '/UIConfig.json')
        .then(function(uiconf)
        {
            var token = self.config.get('token', 'none');
            if (!token || token == 'none') {
                uiconf.sections[0].content[0].value.value = 1;
                uiconf.sections[0].content[1].value = self.config.get('password', '');
            } else {
                uiconf.sections[0].content[0].value.value = 2;
                uiconf.sections[0].content[0].hidden = true;
                uiconf.sections[0].content[1].hidden = true;
                uiconf.sections[0].content[2].hidden = true;
                uiconf.sections[0].content[3].attributes = [{"readonly": true}];
                uiconf.sections[0].content[3].value = token;
                uiconf.sections[0].saveButton.label = self.getI18n('LOGOUT');
                uiconf.sections[0].onSave.method = 'accountLogout';
            }
            uiconf.sections[1].content[0].value = !!self.config.get('hq');
            uiconf.sections[2].content[0].value = self.diagnosticLog.join('\n');
            defer.resolve(uiconf);
        })
        .fail(function()
        {
            defer.reject(new Error());
        });

    return defer.promise;
};

yandexMusic.prototype.getConfigurationFiles = function() {
    return ['config.json'];
}

yandexMusic.prototype.setUIConfig = function(data) {
};

yandexMusic.prototype.getConf = function(varName) {
};

yandexMusic.prototype.setConf = function(varName, varValue) {
};

yandexMusic.prototype.accountLogin = function(data) {
    var self = this;
    var defer = libQ.defer();

    getToken(data, self.logger).then(function (token) {
        self.config.set('token', token);
        self.commandRouter.pushToastMessage('success', self.getI18n('YAM_ACCOUNT'), self.getI18n('LOGIN_SUCCESSFUL'));
        self.initClient();

        var config = self.getUIConfig();
        config.then(function(conf) {
            self.commandRouter.broadcastMessage('pushUiConfig', conf);
        });

        defer.resolve();
    }).fail(function (err) {
        var err_msg;
        if (err instanceof Error && err.message == 'no_username') {
            err_msg = self.getI18n('LOGIN_FAILED_NO_USERNAME');
        } else if (err instanceof Error && err.message == 'account_not_found') {
            err_msg = self.getI18n('LOGIN_FAILED_INVALID_ACCOUNT');
        } else if (err instanceof Error && err.message == 'redirect_url') {
            err_msg = self.getI18n('LOGIN_FAILED_REDIRECT_NOT_SUPPORTED');
        } else if (err instanceof Error && err.message == 'password_not_matched') {
            err_msg = self.getI18n('LOGIN_FAILED_INVALID_PASSWORD');
        } else if (err instanceof Error && err.message == 'invalid_token') {
            err_msg = self.getI18n('LOGIN_FAILED_INVALID_TOKEN');
        } else {
            err_msg = self.getI18n('LOGIN_FAILED');
        }
        self.commandRouter.pushToastMessage('error', self.getI18n('YAM_ACCOUNT'), err_msg);
        self.logger.error('Unable to login, getToken failed: ', err);
        defer.resolve();
    });

    return defer.promise;
};

yandexMusic.prototype.accountLogout = function(data) {
    var self = this;

    self.config.set('token', 'none');
    self.commandRouter.pushToastMessage('success', self.getI18n('YAM_ACCOUNT'), self.getI18n('LOGOUT_SUCCESSFUL'));
    self.initClient();

    var config = self.getUIConfig();
    config.then(function(conf) {
        self.commandRouter.broadcastMessage('pushUiConfig', conf);
    });

    return libQ.resolve();
};

yandexMusic.prototype.configPlaybackSave = function(data) {
    var self = this;

    self.config.set('hq', data.hq);
    self.commandRouter.pushToastMessage('success', self.getI18n('PLAYBACK'), self.getI18n('PLAYBACK_UPDATED'));

    self.hq = !!self.config.get('hq');
    if (self.hq) {
        return self.proxy.start().then(function () {
            return libQ.resolve();
        }).fail(function (err) {
            self.logger.error('Unable to start YaM proxy', err);
            return libQ.reject(err);
        });
    } else {
        self.proxy.stop();
    }

    return libQ.resolve();
};

// Playback Controls ---------------------------------------------------------------------------------------

yandexMusic.prototype.addToBrowseSources = function () {
    var data = {
        name: this.getI18n('YM'),
        uri: 'yam',
        plugin_type: 'music_service',
        plugin_name: 'yam',
        albumart: '/albumart?sourceicon=music_service/yam/yam.png'
    };
    this.commandRouter.volumioAddToBrowseSources(data);
};

yandexMusic.prototype.removeFromBrowseSources = function () {

    this.commandRouter.volumioRemoveToBrowseSources(this.getI18n('YM'));
};

// In consume mode MPD is the active service: Volumio builds state with
// service='mpd' and the stream URL, so both playListManager favourites and
// core next/previous/seek routing look up the MPD plugin instead of this one.
// Delegate those calls for YaM streams here, while keeping the original
// MPD behaviour for other URIs (local files, webradio, other services).
yandexMusic.prototype.installMpdBridge = function () {
    var self = this;
    var mpd = self.mpdPlugin;
    if (!mpd || mpd._yamMpdBridge) return;
    var orig = {
        add: mpd.addToFavourites,
        remove: mpd.removeFromFavourites,
        next: mpd.next,
        previous: mpd.previous
    };

    mpd.addToFavourites = function (data) {
        var trackId = self.getTrackIdFromFavourite(data);
        self.addDiagnosticLog('mpd favourite hook', { method: 'add', uri: data && data.uri, trackId: trackId });
        if (trackId) {
            return self.setTrackFavourite(data, true);
        }
        if (typeof orig.add === 'function') {
            return orig.add.call(this, data);
        }
        return self.commandRouter.playListManager.commonAddToPlaylist(
            '/data/favourites/', 'favourites', (data && data.service) || 'mpd', data && data.uri
        );
    };

    mpd.removeFromFavourites = function (data) {
        var trackId = self.getTrackIdFromFavourite(data);
        self.addDiagnosticLog('mpd favourite hook', { method: 'remove', uri: data && data.uri, trackId: trackId });
        if (trackId) {
            return self.setTrackFavourite(data, false);
        }
        if (typeof orig.remove === 'function') {
            return orig.remove.call(this, data);
        }
        return libQ.resolve();
    };

    mpd.next = function () {
        if (self.isYamPlaybackActive()) {
            return self.next();
        }
        if (typeof orig.next === 'function') {
            return orig.next.apply(this, arguments);
        }
        return libQ.resolve();
    };

    mpd.previous = function () {
        if (self.isYamPlaybackActive()) {
            return self.previous();
        }
        if (typeof orig.previous === 'function') {
            return orig.previous.apply(this, arguments);
        }
        return libQ.resolve();
    };

    mpd._yamMpdBridge = orig;
    self.addDiagnosticLog('mpd bridge installed', {});
};

yandexMusic.prototype.removeMpdBridge = function () {
    var self = this;
    var mpd = self.mpdPlugin;
    if (!mpd || !mpd._yamMpdBridge) return;
    var orig = mpd._yamMpdBridge;
    ['addToFavourites:add', 'removeFromFavourites:remove', 'next:next', 'previous:previous'].forEach(function (pair) {
        var target = pair.split(':')[0];
        var key = pair.split(':')[1];
        if (typeof orig[key] === 'function') {
            mpd[target] = orig[key];
        } else {
            delete mpd[target];
        }
    });
    delete mpd._yamMpdBridge;
    self.addDiagnosticLog('mpd bridge removed', {});
};

yandexMusic.prototype.isYamPlaybackActive = function () {
    if (this.lastPlaybackState) {
        return !!this.resolveTrackInfoFromState(this.lastPlaybackState);
    }
    return !!(this.current_track && this.current_track.track_id);
};

// Volumio sends either the queue item uri (yam/track/<id>) or the actual
// stream URL from MPD state. Normalize both to the numeric Yandex track id.
yandexMusic.prototype.getTrackIdFromFavourite = function (data) {
    var uri = (data && typeof data.uri == 'string') ? data.uri : '';
    var match = uri.match(/^yam\/track\/([^/?#]+)/);
    if (match) {
        return match[1].split('@')[0].split(':')[0] || null;
    }
    if (this.streamTrack && this.streamTrack[uri]) {
        return this.streamTrack[uri];
    }
    return null;
};

yandexMusic.prototype.rememberStreamTrack = function (streamUri, trackId, track) {
    var self = this;
    if (!streamUri || !trackId) return;
    var fullId = String(trackId);
    var baseId = fullId.split('@')[0].split(':')[0];
    if (!baseId) return;
    self.streamTrack[streamUri] = baseId;
    var keys = Object.keys(self.streamTrack);
    if (keys.length > 200) {
        delete self.streamTrack[keys[0]];
    }
    if (track) {
        var ids = fullId.split('@');
        var snapshot = {
            uri: track.uri || ('yam/track/' + fullId),
            track_id: fullId,
            playlist_id: ids.length > 1 ? ids[1] : '',
            title: track.title || track.name || '',
            artist: track.artist || '',
            album: track.album || '',
            duration: track.duration || 0,
            streamUri: streamUri
        };
        self.trackInfo[streamUri] = snapshot;
        if (track.uri) self.trackInfo[track.uri] = snapshot;
        var infoKeys = Object.keys(self.trackInfo);
        while (infoKeys.length > 400) {
            delete self.trackInfo[infoKeys.shift()];
        }
    }
};

yandexMusic.prototype.setTrackFavourite = function (data, liked) {
    var self = this;
    var trackId = self.getTrackIdFromFavourite(data);

    if (!trackId) {
        self.addDiagnosticLog('favourite: unresolved track', { uri: data && data.uri });
        self.commandRouter.pushToastMessage('error', self.getI18n('YAM_ACCOUNT'), self.getI18n('LIKE_FAILED'));
        return libQ.reject(new Error(self.getI18n('LIKE_FAILED')));
    }

    return self.checkUid().then(function (uid) {
        if (!uid) {
            throw new Error(self.getI18n('LOGIN_FAILED'));
        }

        var action = liked ? 'add-multiple' : 'remove';
        var headers = Object.assign({}, self.client.request.config.HEADERS, {
            'Content-Type': 'application/x-www-form-urlencoded'
        });
        return axios.post(
            'https://api.music.yandex.net/users/' + encodeURIComponent(uid) + '/likes/tracks/' + action,
            querystring.stringify({ 'track-ids': trackId }),
            { headers: headers, timeout: 15000 }
        ).then(function (resp) {
            if (resp && resp.data && resp.data.error) {
                throw new Error(resp.data.error.message || 'Yandex Music rejected the like');
            }
            delete self.client._yamLikedTrackCache;
            var likesPlaylist = self.playlists[uid + ':3'];
            if (likesPlaylist) {
                likesPlaylist.tracks = [];
                likesPlaylist.shortTracks = null;
            }
            self.favouriteOverride = { trackId: trackId, liked: !!liked, at: Date.now() };
            self.favouriteRefreshSeq++;
            self.addDiagnosticLog('favourite sent', { trackId: trackId, liked: liked });
            if (typeof self.commandRouter.emitFavourites === 'function') {
                self.commandRouter.emitFavourites({
                    service: 'yam',
                    uri: data.uri,
                    favourite: !!liked
                });
            }
            self.commandRouter.pushToastMessage('success', self.getI18n('YAM_ACCOUNT'), self.getI18n(liked ? 'LIKE_SENT' : 'LIKE_REMOVED'));
        });
    }).fail(function (err) {
        self.addDiagnosticLog('favourite failed', { trackId: trackId, message: err && err.message });
        self.commandRouter.pushToastMessage('error', self.getI18n('YAM_ACCOUNT'), self.getI18n('LIKE_FAILED'));
        throw err;
    });
};

yandexMusic.prototype.addToFavourites = function (data) {
    return this.setTrackFavourite(data, true);
};

yandexMusic.prototype.removeFromFavourites = function (data) {
    return this.setTrackFavourite(data, false);
};

yandexMusic.prototype.handleBrowseUri = function (curUri) {
    var self = this;

    var response;
    var uriParts = curUri.split('/');

    if (curUri.startsWith('yam')) {
        if (curUri == 'yam') {
            response = self.browseRoot();
        } else if (curUri == 'yam/myplaylists') {
            response = self.browseMyPlaylists();
        } else if (curUri == 'yam/customize') {
            response = self.browseCustomize();
        } else if (curUri.startsWith('yam/customize/toggle/')) {
            var encodedTile = curUri.slice('yam/customize/toggle/'.length);
            var tileUri;
            try {
                tileUri = decodeURIComponent(encodedTile);
            } catch (e) {
                tileUri = encodedTile;
            }
            response = self.toggleHomePin(tileUri);
        } else if (curUri.startsWith('yam/like/album/')) {
            response = self.toggleAlbumLike(uriParts.pop());
        } else if (curUri.startsWith('yam/like/artist/')) {
            response = self.toggleArtistLike(uriParts.pop());
        } else if (curUri.startsWith('yam/radio/')) {
            response = self.browseRadio(uriParts.pop());
        } else if (curUri.startsWith('yam/playlist/')) {
            var playlistMatch = curUri.match(/^yam\/playlist\/([^\/]+)(?:\/(\d+))?$/);
            if (playlistMatch) {
                response = self.browsePlaylist(playlistMatch[1], playlistMatch[2] ? parseInt(playlistMatch[2], 10) : 0);
            } else {
                response = libQ.reject();
            }
        } else if (curUri.startsWith('yam/artist/')) {
            response = self.browseArtist(uriParts.pop());
        } else if (curUri.startsWith('yam/album/')) {
            response = self.browseAlbum(uriParts.pop());
        } else if (curUri.startsWith('yam/genre/')) {
            response = self.browseGenre(uriParts.pop());
        } else {
            response = libQ.reject();
        }
    } else {
        response = libQ.reject();
    }

    return response;
};

yandexMusic.prototype.browseRoot = function () {
    var self = this;
    var defer = libQ.defer();

    self.checkUid().then(function (uid) {
        if (!self.uid) {
            var response = {
                navigation: {
                    lists: [
                        {
                            "availableListViews": ["list"],
                            "type": "title",
                            "title": self.getI18n('USERNAME_TIP'),
                            "items": []
                        },
                    ]
                }
            };
            defer.resolve(response);
        } else {
            // Volumio's refresh action calls browseRoot again; don't keep an
            // empty/old landing response for the full cache TTL.
            self.browseCache.del('root');
            self.browseCache.get('root', function(err, value){
                if (!err) {
                    // Root has not been cached yet
                    if (value == undefined) {
                        self.listRoot().then( (data) => {
                            // Set root cache
                            self.browseCache.set('root', data);
                            defer.resolve(data);
                        });
                    } else {
                        // Cached Root
                        defer.resolve(value);
                    }
                } else {
                    defer.reject(new Error(err));
                }
            });
        }
    }).fail(function (err) {
        var response = {
            navigation: {
                lists: [
                    {
                        "availableListViews": ["list"],
                        "type": "title",
                        "title": self.getI18n('NETWORK_ERROR'),
                        "items": []
                    },
                ]
            }
        };
        defer.resolve(response);
    });

    return defer.promise;
};

yandexMusic.prototype.getHomePins = function () {
    var self = this;
    if (!self.config) return null;
    var raw = self.config.get('homeTiles');
    if (raw === undefined || raw === null || raw === '') return null;
    if (Array.isArray(raw)) return raw;
    try {
        var parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : null;
    } catch (e) {
        return null;
    }
};

yandexMusic.prototype.saveHomePins = function (pins) {
    var self = this;
    if (self.config) self.config.set('homeTiles', JSON.stringify(pins || []));
};

yandexMusic.prototype.emptyHomeCatalog = function () {
    return { radio: [], genres: [], selected: [], newReleases: [], popular: [], recent: [] };
};

yandexMusic.prototype.findHomeCatalogItem = function (catalog, uri) {
    if (!catalog || !uri) return null;
    var groups = ['radio', 'genres', 'selected', 'newReleases', 'popular', 'recent'];
    for (var g = 0; g < groups.length; ++g) {
        var list = catalog[groups[g]] || [];
        for (var i = 0; i < list.length; ++i) {
            if (list[i] && list[i].uri === uri) return list[i];
        }
    }
    return null;
};

yandexMusic.prototype.homePinSnapshot = function (item) {
    var title = item.title || item.name || '';
    return {
        id: item.id || item.uri,
        service: 'yam',
        type: item.type || 'folder',
        name: item.name || title,
        title: title,
        artist: item.artist || '',
        album: item.album || '',
        albumart: item.albumart || '/albumart?sourceicon=music_service/yam/icons/playlist.png',
        uri: item.uri
    };
};

yandexMusic.prototype.getHomePinItems = function (catalog) {
    var self = this;
    var saved = self.getHomePins();
    var result = [];
    if (saved === null) {
        // Keep the default station tiles until the user customizes the list.
        ['yam/radio/genre:jazz', 'yam/radio/genre:pop', 'yam/radio/genre:allrock'].forEach(function (uri) {
            var item = self.findHomeCatalogItem(catalog, uri);
            if (item) result.push(self.homePinSnapshot(item));
        });
        return result;
    }
    saved.forEach(function (pin) {
        if (!pin || !pin.uri) return;
        var item = self.findHomeCatalogItem(catalog, pin.uri) || pin;
        result.push(self.homePinSnapshot(item));
    });
    return result;
};

yandexMusic.prototype.homeMyWaveTile = function (catalog) {
    var self = this;
    var item = self.findHomeCatalogItem(catalog, 'yam/radio/user:onyourwave');
    if (item) return self.homePinSnapshot(item);
    return {
        id: 'user:onyourwave',
        service: 'yam',
        type: 'playlist',
        name: self.getI18n('MY_WAVE'),
        title: self.getI18n('MY_WAVE'),
        artist: '',
        album: '',
        albumart: '/albumart?sourceicon=music_service/yam/icons/playlist.png',
        uri: 'yam/radio/user:onyourwave'
    };
};

yandexMusic.prototype.homeCustomizeTile = function () {
    var self = this;
    return {
        id: 'yam:customize',
        service: 'yam',
        type: 'folder',
        name: self.getI18n('CUSTOMIZE_HOME'),
        title: self.getI18n('CUSTOMIZE_HOME'),
        artist: '',
        album: '',
        albumart: '/albumart?sourceicon=music_service/yam/icons/playlist.png',
        uri: 'yam/customize'
    };
};

yandexMusic.prototype.buildHomeTiles = function (response) {
    var self = this;
    var list0 = response.navigation.lists[0];
    var items = (list0.items || []).filter(function (x) { return x && x.uri === 'yam/myplaylists'; }).slice(0, 1);
    if (!items.length) {
        items.push({
            service: 'yam',
            type: 'playlist',
            title: self.getI18n('MY_PLAYLISTS'),
            artist: '',
            album: '',
            albumart: '/albumart?sourceicon=music_service/yam/icons/playlist.png',
            uri: 'yam/myplaylists'
        });
    }
    items.push(self.homeMyWaveTile(self.homeCatalog));

    var seen = {};
    items.forEach(function (item) { if (item.uri) seen[item.uri] = true; });
    ['yam/myplaylists', 'yam/radio/user:onyourwave'].forEach(function (uri) { seen[uri] = true; });
    self.getHomePinItems(self.homeCatalog).forEach(function (pin) {
        if (!pin || !pin.uri || seen[pin.uri]) return;
        seen[pin.uri] = true;
        items.push(pin);
    });
    items.push(self.homeCustomizeTile());

    list0.title = self.getI18n('MY_HOME');
    list0.items = items;
};

yandexMusic.prototype.ensureHomeCatalog = function () {
    var self = this;
    if (self.homeCatalog) return libQ.resolve(self.homeCatalog);
    var defer = libQ.defer();
    self.listRoot().then(function () {
        defer.resolve(self.homeCatalog || self.emptyHomeCatalog());
    }).fail(function (err) {
        defer.reject(err);
    });
    return defer.promise;
};

yandexMusic.prototype.homeToggleEntry = function (item, marker) {
    var self = this;
    var title = item.title || item.name || '';
    return {
        id: 'pin:' + (item.uri || title),
        service: 'yam',
        type: 'folder',
        name: title,
        title: (marker || '') + title,
        artist: item.artist || '',
        album: '',
        albumart: item.albumart || '/albumart?sourceicon=music_service/yam/icons/playlist.png',
        uri: 'yam/customize/toggle/' + encodeURIComponent(item.uri || '')
    };
};

yandexMusic.prototype.buildCustomizeResponse = function (catalog) {
    var self = this;
    catalog = catalog || self.emptyHomeCatalog();
    var pins = self.getHomePinItems(catalog);
    var pinnedMap = {};
    pins.forEach(function (pin) { if (pin.uri) pinnedMap[pin.uri] = true; });

    var lists = [];
    function addList(title, items) {
        if (!items || !items.length) return;
        lists.push({
            availableListViews: ['list'],
            type: 'title',
            title: title,
            items: items
        });
    }
    function uniqueByUri(items) {
        var seen = {};
        return (items || []).filter(function (item) {
            if (!item || !item.uri || seen[item.uri]) return false;
            seen[item.uri] = true;
            return true;
        });
    }
    function mark(items) {
        return uniqueByUri(items).map(function (item) {
            return self.homeToggleEntry(item, pinnedMap[item.uri] ? '✓ ' : '');
        });
    }

    addList(self.getI18n('CUSTOMIZE_EXIT'), [{
        service: 'yam',
        type: 'folder',
        name: self.getI18n('BACK_TO_HOME'),
        title: self.getI18n('BACK_TO_HOME'),
        artist: '',
        album: '',
        albumart: '/albumart?sourceicon=music_service/yam/icons/playlist.png',
        uri: 'yam'
    }]);
    addList(self.getI18n('CUSTOMIZE_PINNED'), pins.map(function (pin) {
        return self.homeToggleEntry(pin, '✕ ');
    }));
    var radio = (catalog.radio || []).filter(function (item) {
        return item && item.uri && item.uri !== 'yam/radio/user:onyourwave';
    });
    addList(self.getI18n('CUSTOMIZE_RADIO'), mark(radio));
    addList(self.getI18n('MY_GENRES'), mark(catalog.genres));
    addList(self.getI18n('MY_POP_PLAYLISTS'), mark(catalog.popular));
    addList(self.getI18n('MY_NEW_RELEASES'), mark(catalog.newReleases));
    addList(self.getI18n('MY_SELECTED'), mark(catalog.selected));
    addList(self.getI18n('MY_PLAY_CONTEXTS'), mark(catalog.recent));

    return { navigation: { lists: lists } };
};

yandexMusic.prototype.browseCustomize = function () {
    var self = this;
    var defer = libQ.defer();
    self.ensureHomeCatalog().then(function (catalog) {
        defer.resolve(self.buildCustomizeResponse(catalog));
    }, function (err) {
        defer.reject(new Error(err));
    });
    return defer.promise;
};

yandexMusic.prototype.toggleHomePin = function (uri) {
    var self = this;
    var defer = libQ.defer();
    self.ensureHomeCatalog().then(function (catalog) {
        var fixed = { 'yam/myplaylists': true, 'yam/radio/user:onyourwave': true };
        if (fixed[uri]) {
            defer.resolve(self.buildCustomizeResponse(catalog));
            return;
        }
        var pins = self.getHomePinItems(catalog);
        var idx = -1;
        for (var i = 0; i < pins.length; ++i) {
            if (pins[i].uri === uri) { idx = i; break; }
        }
        var added = false;
        if (idx >= 0) {
            pins.splice(idx, 1);
        } else {
            var item = self.findHomeCatalogItem(catalog, uri);
            if (!item) {
                defer.reject(new Error('Unknown home tile'));
                return;
            }
            pins.push(self.homePinSnapshot(item));
            added = true;
        }
        var seen = {};
        var cleaned = [];
        pins.forEach(function (pin) {
            if (!pin || !pin.uri || fixed[pin.uri] || seen[pin.uri]) return;
            seen[pin.uri] = true;
            cleaned.push(self.homePinSnapshot(pin));
        });
        self.saveHomePins(cleaned);
        if (self.browseCache && self.browseCache.del) self.browseCache.del('root');
        self.addDiagnosticLog('home tile toggled', { uri: uri, added: added, count: cleaned.length });
        self.commandRouter.pushToastMessage('success', self.getI18n('YM'), self.getI18n(added ? 'PINNED_HOME_TILE' : 'UNPINNED_HOME_TILE'));
        var response = self.buildCustomizeResponse(catalog);
        response.saveInBrowsingHistory = false;
        defer.resolve(response);
    }, function (err) {
        defer.reject(new Error(err));
    });
    return defer.promise;
};

yandexMusic.prototype.listRoot = function () {
    var self = this;
    var defer = libQ.defer();
    var homeCatalog = self.emptyHomeCatalog();
    self.homeCatalog = homeCatalog;

    var response = {
        navigation: {
            lists: [
                {
                    "availableListViews": [
                        "grid","list"
                    ],
                    "type": "title",
                    "title": self.getI18n('MY_HOME'),
                    "items": [
                        {
                            service: 'yam',
                            type: 'playlist',
                            title: self.getI18n('MY_PLAYLISTS'),
                            artist: '',
                            album: '',
                            albumart: '/albumart?sourceicon=music_service/yam/icons/playlist.png',
                            uri: 'yam/myplaylists'
                        },
                    ]
                },
                {
                    "availableListViews": ["grid"],
                    "type": "title",
                    "title": self.getI18n('MY_GENRES'),
                    "items": []
                },
                {
                    "availableListViews": [
                        "grid","list"
                    ],
                    "type": "title",
                    "title": self.getI18n('MY_SELECTED'),
                    "items": [
                    ]
                },
                {
                    "availableListViews": [
                        "grid","list"
                    ],
                    "type": "title",
                    "title": self.getI18n('MY_NEW_RELEASES'),
                    "items": [
                    ]
                },
                {
                    "availableListViews": [
                        "grid","list"
                    ],
                    "type": "title",
                    "title": self.getI18n('MY_POP_PLAYLISTS'),
                    "items": [
                    ]
                },
                {
                    "availableListViews": [
                        "grid","list"
                    ],
                    "type": "title",
                    "title": self.getI18n('MY_PLAY_CONTEXTS'),
                    "items": [
                    ]
                },
                {
                    "availableListViews": ["grid", "list"],
                    "type": "title",
                    "title": self.getI18n('MY_MORE_PLAYLISTS'),
                    "items": []
                },
            ]
        }
    };

    var requestedBlocks = 'personal-playlists,new-releases,new-playlists,play-contexts,playlists';
    self.addDiagnosticLog('landing request started', { blocks: requestedBlocks, uid: self.uid });
    self.client.landing.getLandingBlocks(requestedBlocks).then(function (resp) {
        var result = resp && resp.result;
        var landingBlocks = result && Array.isArray(result.blocks) ? result.blocks : [];
        self.addDiagnosticLog('landing response received', {
            responseKeys: resp ? Object.keys(resp) : [],
            resultKeys: result ? Object.keys(result) : [],
            blocks: landingBlocks.map(function (x) {
                return { type: x.type, title: x.title, entitiesCount: Array.isArray(x.entities) ? x.entities.length : null,
                    keys: Object.keys(x) };
            })
        });
        var p = new playlist(self.client, self.uid);
        var block;
        // Selected for You
        block = resp.result.blocks.find(function (x) { return x.type == 'personal-playlists'; });
        if (block) {
            var blocks = block.entities.map(function (x) { return p.landingToPlaylist(x.data.data); });
            for (var i = 0; i < blocks.length; ++i) {
                self.titles[blocks[i].id] = blocks[i].title;
                response.navigation.lists[2].items.push(blocks[i]);
                homeCatalog.selected.push(blocks[i]);
            }
        }
        // New releases
        block = resp.result.blocks.find(function (x) { return x.type == 'new-releases'; });
        if (block) {
            var blocks = block.entities.map(function (x) { return p.albumToAlbum(x.data); });
            for (var i = 0; i < blocks.length; ++i) {
                response.navigation.lists[3].items.push(blocks[i]);
                homeCatalog.newReleases.push(blocks[i]);
            }
        }
        // Popular playlists
        block = resp.result.blocks.find(function (x) { return x.type == 'new-playlists'; });
        if (block) {
            var blocks = block.entities.map(function (x) { return p.landingToPlaylist(x.data); });
            for (var i = 0; i < blocks.length; ++i) {
                self.titles[blocks[i].id] = blocks[i].title;
                response.navigation.lists[4].items.push(blocks[i]);
                homeCatalog.popular.push(blocks[i]);
            }
        }
        // Recently played
        block = resp.result.blocks.find(function (x) { return x.type == 'play-contexts'; });
        if (block) {
            var albums = block.entities.filter(function (x) { return x.data.context == 'album'; });
            var blocks = albums.map(function (x) { return p.albumToAlbum(x.data.payload); });
            for (var i = 0; i < blocks.length; ++i) {
                response.navigation.lists[5].items.push(blocks[i]);
                homeCatalog.recent.push(blocks[i]);
            }
        }
        // This block contains actual playlist objects. Mixes and chart use
        // different entity types and cannot be opened through the playlist route.
        block = resp.result.blocks.find(function (x) { return x.type == 'playlists'; });
        if (block) {
            var playlistEntities = block.entities || block.playlists || block.data || [];
            if (!Array.isArray(playlistEntities)) playlistEntities = [];
            self.addDiagnosticLog('playlists block inspected', {
                blockKeys: Object.keys(block), entityCount: playlistEntities.length,
                firstEntity: playlistEntities.length ? playlistEntities[0] : null
            });
            var acceptedPlaylists = [];
            var rejectedEntities = 0;
            playlistEntities.forEach(function (entity) {
                var data = entity;
                // Landing entities have changed shape between API versions
                // (plain Playlist, BlockEntity, or one/more `data` wrappers).
                for (var depth = 0; depth < 4 && data; ++depth) {
                    if (data.uid !== undefined && data.kind !== undefined) break;
                    data = data.data || data.playlist || data.payload;
                }
                if (!data || data.uid === undefined || data.kind === undefined) {
                    rejectedEntities++;
                    return;
                }
                var item = p.landingToPlaylist(data);
                self.titles[item.id] = item.title;
                response.navigation.lists[6].items.push(item);
                homeCatalog.popular.push(item);
                acceptedPlaylists.push({ id: item.id, title: item.title });
            });
            self.addDiagnosticLog('playlists mapping finished', {
                acceptedCount: acceptedPlaylists.length, rejectedCount: rejectedEntities,
                accepted: acceptedPlaylists.slice(0, 10)
            });
        } else self.addDiagnosticLog('playlists block missing from landing response');
        // Radio dashboard + genres (both optional: a failure must not break root)
        var pending = 2;
        var finish = function () {
            if (--pending === 0) {
                homeCatalog.genres = (response.navigation.lists[1] && response.navigation.lists[1].items)
                    ? response.navigation.lists[1].items.slice() : [];
                self.buildHomeTiles(response);
                // Hide sections with no content (e.g. "more playlists" when the
                // landing response has no such block for the account/region).
                response.navigation.lists = response.navigation.lists.filter(function (list) {
                    return list.items && list.items.length > 0;
                });
                defer.resolve(response);
            }
        };
        self.client.rotor.getRotorStationsDashboard().then(function (resp) {
            try {
                var blocks = resp.result.stations.map(function (x) { return p.stationToRadio(x.station); });
                for (var i = 0; i < blocks.length; ++i) {
                    self.titles[blocks[i].id] = blocks[i].title;
                    homeCatalog.radio.push(blocks[i]);
                }
            } catch (err) {
                self.addDiagnosticLog('rotor dashboard mapping failed', { message: err && err.message ? err.message : String(err) });
            }
            finish();
        }, function (err) {
            self.addDiagnosticLog('rotor dashboard failed', { message: err && err.message ? err.message : String(err) });
            finish();
        });
        self.fillGenreList(response).then(function () { finish(); }, function () { finish(); });
    }).catch(function (err) {
        self.addDiagnosticLog('landing request failed', { message: err && err.message, status: err && err.status, error: String(err) });
        defer.reject(new Error());
    });

    return defer.promise;
};

yandexMusic.prototype.fillGenreList = function (response) {
    var self = this;
    var defer = libQ.defer();
    self.client.default.getGenres().then(function (resp) {
        var p = new playlist(self.client, self.uid);
        var genres = (resp && resp.result) || [];
        var items = [];
        for (var i = 0; i < genres.length; ++i) {
            var g = genres[i];
            if (!g || !g.id || g.id === 'all' || g.showInMenu === false) continue;
            self.genreTitles[g.id] = g.title;
            items.push(p.genreToFolder(g));
        }
        if (response.navigation.lists[1]) {
            response.navigation.lists[1].items = items;
        }
        defer.resolve(response);
    }, function (err) {
        self.addDiagnosticLog('genres request failed', { message: err && err.message ? err.message : String(err) });
        defer.resolve(response);
    });
    return defer.promise;
};

yandexMusic.prototype.browseMyPlaylists = function () {
    var self = this;
    var defer = libQ.defer();

    self.client.user.getPlayLists(self.uid).then(function (resp) {

        var response = {
            navigation: {
                lists: [
                    {
                        "availableListViews": [
                            "grid","list"
                        ],
                        "type": "title",
                        "title": self.getI18n('MY_PLAYLISTS'),
                        "items": [
                            {
                                id: self.uid + ':3',
                                service: 'yam',
                                type: 'playlist',
                                name: self.getI18n('MY_LIKES'),
                                title: self.getI18n('MY_LIKES'),
                                albumart: 'https://avatars.yandex.net/get-music-user-playlist/11418140/favorit-playlist-cover.bb48fdb9b9f4/200x200',
                                uri: 'yam/playlist/' + self.uid + ':3',
                            },
                        ],
                    }
                ]
            }
        };

        // Likes playlist: kind=3
        self.titles[self.uid + ':3'] = self.getI18n('MY_LIKES');

        var p = new playlist(self.client, self.uid);
        var blocks = resp.result.map(function (x) { return p.landingToPlaylist(x); });
        for (var i = 0; i < blocks.length; ++i) {
            self.titles[blocks[i].id] = blocks[i].title;
            response.navigation.lists[0].items.push(blocks[i]);
        }

        defer.resolve(response);
    }).catch(function (err) {
        defer.reject(new Error());
    });

    return defer.promise;
};

yandexMusic.prototype.browseRadio = function (playlist_id) {
    var self = this;
    var defer = libQ.defer();

    // Always start a fresh station session for the browse page.
    self.playlists[playlist_id] = new playlist(self.client, self.uid, playlist_id, 'radio', self.logger);
    self.playlists[playlist_id].title = self.titles[playlist_id] || playlist_id;
    var p = self.playlists[playlist_id];

    p.fetchRadioPool(10).then(function (tracks) {
        return p.markFavouriteStates(tracks).then(function (tracks) {
            var response = {
                navigation: {
                    lists: [
                        {
                            "availableListViews": ["list"],
                            "type": "playlist",
                            "title": p.title,
                            "items": tracks
                        }
                    ]
                }
            };
            defer.resolve(response);
        });
    }).fail(function (err) {
        self.addDiagnosticLog('radio browse failed', {
            station: playlist_id,
            message: err && err.message ? err.message : String(err)
        });
        defer.reject(new Error());
    });

    return defer.promise;
};

yandexMusic.prototype.browsePlaylist = function (playlist_id, page) {
    var self = this;
    var defer = libQ.defer();
    var pageIndex = Math.max(0, Number(page) || 0);

    if (!self.playlists[playlist_id]) {
        self.playlists[playlist_id] = new playlist(self.client, self.uid, playlist_id, 'playlist', self.logger);
    }
    var p = self.playlists[playlist_id];
    if (!p.title) p.title = self.titles[playlist_id] || '';

    p.fetchPage(pageIndex).then(function (tracks) {
        return p.markFavouriteStates(tracks).then(function (tracks) {
            var items = tracks.slice();
            var total = p.shortTracks ? p.shortTracks.length : ((pageIndex + 1) * p.pageSize);
            var nextStart = (pageIndex + 1) * p.pageSize;
            if (total > nextStart) {
                var last = Math.min(total, nextStart + p.pageSize);
                var label = self.getI18n('LOAD_MORE') + ' (' + (nextStart + 1) + '–' + last + ')';
                items.push({
                    id: playlist_id + ':more:' + (pageIndex + 1),
                    service: 'yam',
                    type: 'folder',
                    name: label,
                    title: label,
                    artist: '',
                    album: '',
                    albumart: '/albumart?sourceicon=music_service/yam/icons/playlist.png',
                    uri: 'yam/playlist/' + playlist_id + '/' + (pageIndex + 1)
                });
            }
            var response = {
                navigation: {
                    lists: [
                        {
                            "availableListViews": ["list"],
                            "type": "playlist",
                            "title": p.title || playlist_id,
                            "items": items
                        }
                    ]
                }
            };
            defer.resolve(response);
        });
    }).fail(function (err) {
        self.addDiagnosticLog('playlist browse failed', {
            playlist: playlist_id, page: pageIndex,
            message: err && err.message ? err.message : String(err)
        });
        defer.reject(new Error());
    });

    return defer.promise;
};

yandexMusic.prototype.getLikedAlbumIds = function () {
    var self = this;
    if (!self.uid) return libQ.resolve({});
    var cache = self.likedAlbumsCache;
    if (cache && cache.userId === String(self.uid) && cache.expiresAt > Date.now()) {
        return libQ.resolve(cache.ids);
    }
    var defer = libQ.defer();
    self.client.request.request({
        method: 'GET',
        url: '/users/{uid}/likes/albums',
        path: { uid: self.uid }
    }).then(function (resp) {
        var list = Array.isArray(resp && resp.result) ? resp.result : [];
        var ids = {};
        list.forEach(function (item) {
            var id = item && typeof item === 'object' ? item.id : item;
            if (id !== undefined && id !== null) ids[String(id)] = true;
        });
        self.likedAlbumsCache = { userId: String(self.uid), expiresAt: Date.now() + 60000, ids: ids };
        defer.resolve(ids);
    }, function (err) {
        defer.reject(err);
    });
    return defer.promise;
};

yandexMusic.prototype.getLikedArtistIds = function () {
    var self = this;
    if (!self.uid) return libQ.resolve({});
    var cache = self.likedArtistsCache;
    if (cache && cache.userId === String(self.uid) && cache.expiresAt > Date.now()) {
        return libQ.resolve(cache.ids);
    }
    var defer = libQ.defer();
    self.client.request.request({
        method: 'GET',
        url: '/users/{uid}/likes/artists',
        path: { uid: self.uid }
    }).then(function (resp) {
        var list = Array.isArray(resp && resp.result) ? resp.result : [];
        var ids = {};
        list.forEach(function (item) {
            var id = item && typeof item === 'object' ? item.id : item;
            if (id !== undefined && id !== null) ids[String(id)] = true;
        });
        self.likedArtistsCache = { userId: String(self.uid), expiresAt: Date.now() + 60000, ids: ids };
        defer.resolve(ids);
    }, function (err) {
        defer.reject(err);
    });
    return defer.promise;
};

yandexMusic.prototype.likeActionItem = function (kind, id, liked) {
    var self = this;
    var isAlbum = kind === 'album';
    var label = self.getI18n(isAlbum ? (liked ? 'UNLIKE_ALBUM' : 'LIKE_ALBUM') : (liked ? 'UNLIKE_ARTIST' : 'LIKE_ARTIST'));
    return {
        id: 'like:' + kind + ':' + id,
        service: 'yam',
        type: 'folder',
        name: label,
        title: label,
        artist: '',
        album: '',
        albumart: '/albumart?sourceicon=music_service/yam/icons/' + (isAlbum ? 'album.png' : 'artist.png'),
        uri: 'yam/like/' + kind + '/' + id
    };
};

yandexMusic.prototype.postLikedEntity = function (uid, plural, id, add) {
    var self = this;
    var headers = Object.assign({}, self.client.request.config.HEADERS, {
        'Content-Type': 'application/x-www-form-urlencoded'
    });
    var field = plural === 'albums' ? 'albumIds' : 'artistIds';
    var body = {};
    body[field] = String(id);
    return axios.post(
        'https://api.music.yandex.net/users/' + encodeURIComponent(uid) + '/likes/' + plural + (add ? '/add-multiple' : '/remove'),
        querystring.stringify(body),
        { headers: headers, timeout: 15000 }
    ).then(function (resp) {
        if (resp && resp.data && resp.data.error) {
            throw new Error(resp.data.error.message || 'Yandex Music rejected the like');
        }
    });
};

yandexMusic.prototype.toggleEntityLike = function (kind, id, browseFn) {
    var self = this;
    var defer = libQ.defer();
    var isAlbum = kind === 'album';
    var plural = isAlbum ? 'albums' : 'artists';

    self.checkUid().then(function (uid) {
        if (!uid) throw new Error(self.getI18n('LOGIN_FAILED'));
        var idsPromise = isAlbum ? self.getLikedAlbumIds() : self.getLikedArtistIds();
        return idsPromise.then(function (ids) {
            var wasLiked = !!ids[String(id)];
            return self.postLikedEntity(uid, plural, id, !wasLiked).then(function () {
                if (isAlbum) self.likedAlbumsCache = null;
                else self.likedArtistsCache = null;
                self.addDiagnosticLog('entity like toggled', { kind: kind, id: id, liked: !wasLiked });
                var toastKey = isAlbum ? (wasLiked ? 'ALBUM_UNLIKED' : 'ALBUM_LIKED') : (wasLiked ? 'ARTIST_UNLIKED' : 'ARTIST_LIKED');
                self.commandRouter.pushToastMessage('success', self.getI18n('YAM_ACCOUNT'), self.getI18n(toastKey));
                return browseFn.call(self, id).then(function (response) {
                    response.saveInBrowsingHistory = false;
                    defer.resolve(response);
                });
            });
        });
    }).fail(function (err) {
        self.addDiagnosticLog('entity like failed', { kind: kind, id: id, message: err && err.message ? err.message : String(err) });
        self.commandRouter.pushToastMessage('error', self.getI18n('YAM_ACCOUNT'), self.getI18n('LIKE_FAILED'));
        defer.reject(err);
    });

    return defer.promise;
};

yandexMusic.prototype.toggleAlbumLike = function (album_id) {
    return this.toggleEntityLike('album', album_id, this.browseAlbum);
};

yandexMusic.prototype.toggleArtistLike = function (artist_id) {
    return this.toggleEntityLike('artist', artist_id, this.browseArtist);
};

yandexMusic.prototype.browseArtist = function (playlist_id) {
    var self = this;
    var defer = libQ.defer();

    var internal_id = 'a' + playlist_id;

    if (!self.playlists[internal_id]) {
        self.playlists[internal_id] = new playlist(self.client, self.uid, playlist_id, 'artist', self.logger);
    }
    var p = self.playlists[internal_id];

    p.fetch().then(function (albums) {
        return self.getLikedArtistIds().then(function (ids) { return ids; }, function () { return {}; }).then(function (ids) {
            var liked = !!ids[String(playlist_id)];
            var response = {
                navigation: {
                    lists: [
                        {
                            "availableListViews": ["list"],
                            "type": "title",
                            "title": self.getI18n('ACTIONS'),
                            "items": [self.likeActionItem('artist', playlist_id, liked)]
                        },
                        {
                            "availableListViews": ["grid", "list"],
                            "type": "title",
                            "title": self.getI18n('SEARCH_ALBUMS_SECTION'),
                            "items": albums
                        }
                    ],
                    info: p.artistInfo()
                }
            };
            defer.resolve(response);
        });
    }).fail(function (err) {
        self.addDiagnosticLog('artist browse failed', { artist: playlist_id, message: err && err.message ? err.message : String(err) });
        defer.reject(new Error());
    });

    return defer.promise;
};

yandexMusic.prototype.browseAlbum = function (playlist_id) {
    var self = this;
    var defer = libQ.defer();

    if (!self.playlists[playlist_id]) {
        self.playlists[playlist_id] = new playlist(self.client, self.uid, playlist_id, 'album', self.logger);
    }
    var p = self.playlists[playlist_id];

    p.fetch().then(function (tracks) {
        return p.markFavouriteStates(tracks).then(function (tracks) {
            return self.getLikedAlbumIds().then(function (ids) { return ids; }, function () { return {}; }).then(function (ids) {
                var liked = !!ids[String(playlist_id)];
                var lists = [
                    {
                        "availableListViews": ["list"],
                        "type": "title",
                        "title": self.getI18n('ACTIONS'),
                        "items": [self.likeActionItem('album', playlist_id, liked)]
                    }
                ];
                var albumArtists = (p.album && p.album.artists) || [];
                if (albumArtists.length) {
                    lists.push({
                        "availableListViews": ["grid", "list"],
                        "type": "title",
                        "title": self.getI18n('SEARCH_ARTISTS_SECTION'),
                        "items": albumArtists.map(function (artist) { return p.artistToArtist(artist); })
                    });
                }
                lists.push({
                    "availableListViews": ["list"],
                    "type": "playlist",
                    "title": self.getI18n('SEARCH_SONGS_SECTION'),
                    "items": tracks
                });
                var response = {
                    navigation: {
                        lists: lists,
                        info: p.albumInfo()
                    }
                };
                defer.resolve(response);
            });
        });
    }).fail(function (err) {
        self.addDiagnosticLog('album browse failed', { album: playlist_id, message: err && err.message ? err.message : String(err) });
        defer.reject(new Error());
    });

    return defer.promise;
};

// Resolve what is actually playing from the core state. streamTrack/trackInfo
// gives the track for the proxy/stream URL; transient non-consume states use
// yam/track/<id>. This is the only place current_track is changed.
yandexMusic.prototype.browseGenre = function (genre_id) {
    var self = this;
    var defer = libQ.defer();

    self.client.tags.getPlaylistsIdsByTag(genre_id).then(function (resp) {
        var result = (resp && resp.result) || {};
        var title = (result.tag && result.tag.name) || self.genreTitles[genre_id] || genre_id;
        var ids = Array.isArray(result.ids) ? result.ids.slice(0, 40) : [];
        var response = {
            navigation: {
                lists: [
                    {
                        "availableListViews": ["grid", "list"],
                        "type": "title",
                        "title": title,
                        "items": []
                    }
                ]
            }
        };
        if (!ids.length) {
            defer.resolve(response);
            return;
        }
        var playlistIds = ids.map(function (id) { return id.uid + ':' + id.kind; });
        self.client.playlists.getPlaylistsByIds({ playlistIds: playlistIds }).then(function (pResp) {
            var res = (pResp && pResp.result) || {};
            var playlists = Array.isArray(res) ? res : (res.playlists || []);
            var p = new playlist(self.client, self.uid);
            for (var i = 0; i < playlists.length; ++i) {
                var pl = playlists[i];
                if (!pl || pl.uid === undefined || pl.kind === undefined) continue;
                var item = p.landingToPlaylist(pl);
                self.titles[item.id] = item.title;
                response.navigation.lists[0].items.push(item);
            }
            defer.resolve(response);
        }, function (err) {
            self.addDiagnosticLog('genre playlists failed', {
                genre: genre_id, message: err && err.message ? err.message : String(err)
            });
            defer.resolve(response);
        });
    }, function (err) {
        self.addDiagnosticLog('genre tag failed', { genre: genre_id, message: err && err.message ? err.message : String(err) });
        defer.reject(new Error());
    });

    return defer.promise;
};

yandexMusic.prototype.resolveTrackInfoFromState = function (state) {
    var self = this;
    if (!state || typeof state.uri != 'string' || !state.uri) return null;
    var info = self.trackInfo[state.uri];
    if (info) {
        if (!info.streamUri && /^https?:\/\//.test(state.uri)) info.streamUri = state.uri;
        return info;
    }
    var match = state.uri.match(/^yam\/track\/([^/?#]+)/);
    if (!match) return null;
    var raw = match[1];
    var ids = raw.split('@');
    return {
        uri: state.uri,
        track_id: raw,
        playlist_id: ids.length > 1 ? ids[1] : '',
        title: state.title || '',
        artist: state.artist || '',
        album: state.album || '',
        duration: state.duration || 0,
        streamUri: ''
    };
};

yandexMusic.prototype.endPlayingTrack = function (now) {
    var self = this;
    var prev = self.current_track;
    if (!prev) return;
    var p = self.playlists[prev.playlist_id];
    if (p && p.type == 'radio') {
        var played = Math.max(0, (now - (prev.start || now)) / 1000);
        var is_finished = prev.duration ? Math.abs(played - prev.duration) < 8 : false;
        p.onEndTrack(prev.track_id, played, is_finished).then(null, function (err) {
            if (self.logger && self.logger.warn) {
                self.logger.warn('radio end feedback failed: ' + (err && err.message ? err.message : err));
            }
        });
    }
};

yandexMusic.prototype.radioQueueRemaining = function (playlist_id) {
    var self = this;
    var sm = self.commandRouter.stateMachine;
    if (!sm || typeof sm.getQueue !== 'function') return 0;
    var queue = sm.getQueue() || [];
    var pos = sm.currentPosition || 0;
    var suffix = '@' + playlist_id;
    var count = 0;
    for (var i = pos + 1; i < queue.length; ++i) {
        var uri = queue[i] && queue[i].uri;
        if (uri && uri.indexOf(suffix) !== -1) count++;
    }
    return count;
};

yandexMusic.prototype.refillRadio = function (playlist_id) {
    var self = this;
    var p = self.playlists[playlist_id];
    if (!p || p.type != 'radio') return;
    if (self.radioRefillInFlight === playlist_id) return;
    if (self.radioQueueRemaining(playlist_id) >= 5) return;

    self.radioRefillInFlight = playlist_id;
    var release = function () {
        if (self.radioRefillInFlight === playlist_id) self.radioRefillInFlight = '';
    };

    p.fetch().then(function () {
        // Do not append tracks from a station the user already left.
        if (!self.current_track || self.current_track.playlist_id !== playlist_id) {
            release();
            return;
        }
        var newTracks = (p.new_tracks || []).slice();
        if (!newTracks.length) {
            release();
            return;
        }
        self.addDiagnosticLog('radio queue add', { station: playlist_id, count: newTracks.length });
        return self.commandRouter.addQueueItems(newTracks.map(function (t) {
            return { uri: t.uri, service: 'yam' };
        })).then(function () {
            release();
        });
    }).then(null, function (err) {
        release();
        self.addDiagnosticLog('radio refill failed', { station: playlist_id, message: err && err.message ? err.message : String(err) });
    });
};

yandexMusic.prototype.syncPlayingTrack = function (state) {
    var self = this;
    if (!state) return;
    // Core stop/queue-change pushStates still carry a queue uri; they are not
    // actual track starts and must not invalidate an in-flight clearAddPlayTrack.
    if (state.status && state.status !== 'play' && state.status !== 'pause') return;
    var info = self.resolveTrackInfoFromState(state);
    if (!info) return;

    var cur = self.current_track;
    if (cur && info.track_id === cur.track_id) {
        // Transient yam/track state vs stream URL for the same track: not a change.
        if (!info.streamUri || !cur.streamUri || info.streamUri === cur.streamUri) {
            if (!cur.streamUri && info.streamUri) cur.streamUri = info.streamUri;
            return;
        }
    }

    var now = Date.now();
    self.endPlayingTrack(now);
    // A new actual playback epoch invalidates any pending prefetch/URL fetch.
    self.playSeq++;
    self.prefetched = null;
    self.prefetchInFlight = null;
    self.current_track = Object.assign({}, info, { start: now });
    self.addDiagnosticLog('playing track', {
        track: self.current_track.track_id,
        playlist: self.current_track.playlist_id,
        position: self.commandRouter.stateMachine ? self.commandRouter.stateMachine.currentPosition : undefined,
        source: info.streamUri ? 'stream' : 'uri'
    });

    if (self.current_track.playlist_id) {
        var p = self.playlists[self.current_track.playlist_id];
        if (p && p.type == 'radio') {
            p.onStartTrack(self.current_track.track_id).then(null, function (err) {
                if (self.logger && self.logger.warn) {
                    self.logger.warn('radio start feedback failed: ' + (err && err.message ? err.message : err));
                }
            });
            self.refillRadio(self.current_track.playlist_id);
        }
    }
};

// Define a method to clear, add, and play a track
yandexMusic.prototype.clearAddPlayTrack = function(track) {
    var self = this;
    var seq = ++self.playSeq;
    self.prefetched = null;
    self.prefetchInFlight = null;

    var track_id = track.uri.split('/').pop();
    var track_uri;

    self.positionAtPrefetch = -1;
    var stale = function () { return seq !== self.playSeq; };

    return self.mpdPlugin.sendMpdCommand('stop', [])
        .then(function () {
            if (stale()) return libQ.reject({ stale: true });
            return self.mpdPlugin.sendMpdCommand('clear', []);
        })
        .then(function () {
            if (stale()) return libQ.reject({ stale: true });
            return getTrackUrl(self.client, track_id, self.hq, self.logger, self.proxy.port);
        })
        .then(function (data) {
            if (stale()) return libQ.reject({ stale: true });
            track_uri = data.uri;
            track.codec = data.codec;
            track.bitrate = data.bitrate;
            self.rememberStreamTrack(data.uri, track_id, track);
            self.addDiagnosticLog('clearAddPlayTrack', { track: track_id, codec: data.codec, bitrate: data.bitrate, quality: data.quality, ext: data.ext });
            return self.mpdPlugin.sendMpdCommand('addid "' + track_uri + '"', []);
        })
        .then(function (resp)  {
            if (stale()) return libQ.reject({ stale: true });
            if (resp && resp.Id !== undefined) {
                var cmds = [
                    {command: 'addtagid', parameters: [resp.Id, 'title', track.title]},
                    {command: 'addtagid', parameters: [resp.Id, 'album', track.album]},
                    {command: 'addtagid', parameters: [resp.Id, 'artist', track.artist]}
                ];
                return self.mpdPlugin.sendMpdCommandArray(cmds);
            }
            return libQ.resolve();
        })
        .then(function () {
            if (stale()) return libQ.reject({ stale: true });
            return self.logMpdPlaylist();
        })
        .then(function () {
            if (stale()) return libQ.reject({ stale: true });
            self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
            return self.mpdPlugin.sendMpdCommand('play', []);
        })
        .then(function () {
            return libQ.resolve();
        })
        .fail(function (err) {
            if (err && err.stale) return libQ.resolve();
            throw err;
        });
};

// Prefetch the next track for gapless playback. It must never change the
// currently playing track or add a stale stream after a skip/clear.
yandexMusic.prototype.prefetch = function(track) {
    var self = this;
    var seq = self.playSeq;
    var track_id = track.uri.split('/').pop();

    if (self.prefetched && self.prefetched.seq === seq && self.prefetched.trackUri === track.uri) {
        self.addDiagnosticLog('prefetch skipped', { track: track_id, reason: 'already prefetched' });
        return libQ.resolve();
    }
    if (self.prefetchInFlight && self.prefetchInFlight.seq === seq && self.prefetchInFlight.trackUri === track.uri) {
        return libQ.resolve();
    }

    var token = {};
    self.prefetchInFlight = { trackUri: track.uri, seq: seq, token: token };
    self.positionAtPrefetch = self.commandRouter.stateMachine.currentPosition;

    var stale = function () {
        return seq !== self.playSeq || !self.prefetchInFlight || self.prefetchInFlight.token !== token;
    };

    return getTrackUrl(self.client, track_id, self.hq, self.logger, self.proxy.port)
        .then(function (data) {
            if (stale()) return libQ.reject({ stale: true });
            self.rememberStreamTrack(data.uri, track_id, track);
            self.addDiagnosticLog('prefetch', { track: track_id, uri: data.uri, positionAtPrefetch: self.positionAtPrefetch });
            return self.mpdPlugin.sendMpdCommand('addid "' + data.uri + '"', []).then(function (resp) {
                return { data: data, resp: resp };
            });
        })
        .then(function (result) {
            if (stale()) return libQ.reject({ stale: true });
            self.prefetched = { trackUri: track.uri, streamUri: result.data.uri, seq: seq };
            if (result.resp && result.resp.Id !== undefined) {
                var cmds = [
                    {command: 'addtagid', parameters: [result.resp.Id, 'title', track.title]},
                    {command: 'addtagid', parameters: [result.resp.Id, 'album', track.album]},
                    {command: 'addtagid', parameters: [result.resp.Id, 'artist', track.artist]}
                ];
                return self.mpdPlugin.sendMpdCommandArray(cmds);
            }
            return libQ.resolve();
        })
        .then(function () {
            if (stale()) return libQ.reject({ stale: true });
            return self.logMpdPlaylist();
        })
        .then(function () {
            if (stale()) return libQ.reject({ stale: true });
            self.prefetchInFlight = null;
            return self.mpdPlugin.sendMpdCommand('consume 1', []);
        })
        .then(function () {
            return libQ.resolve();
        }, function (err) {
            if (self.prefetchInFlight && self.prefetchInFlight.token === token) {
                self.prefetchInFlight = null;
            }
            if (err && err.stale) return libQ.resolve();
            throw err;
        });
};

yandexMusic.prototype.emitCurrentTrackFavourite = function (trackId, favourite, seq, uri) {
    var self = this;
    if (typeof self.commandRouter.emitFavourites !== 'function') return;
    var timer = setTimeout(function () {
        if (seq !== self.favouriteRefreshSeq) return;
        self.commandRouter.emitFavourites({
            service: 'yam',
            uri: uri,
            favourite: !!favourite
        });
    }, 150);
    if (timer && typeof timer.unref === 'function') timer.unref();
};

// Core's checkFavourites() overrides the heart after every pushState using the
// local Volumio favourites DB. Re-emit the Yandex account state just after it.
yandexMusic.prototype.refreshCurrentTrackFavourite = function (state) {
    var self = this;
    if (!state || typeof state.uri != 'string') return;
    var trackId = self.getTrackIdFromFavourite({ uri: state.uri });
    if (!trackId || !self.uid || !self.client) return;

    var seq = ++self.favouriteRefreshSeq;
    var override = self.favouriteOverride;
    if (override && override.trackId === trackId && Date.now() - override.at < 10000) {
        self.emitCurrentTrackFavourite(trackId, override.liked, seq, state.uri);
        return;
    }

    var likes = new playlist(self.client, self.uid);
    likes.getLikedTrackIds().then(function (ids) {
        if (seq !== self.favouriteRefreshSeq) return;
        var liked = !!ids[trackId];
        self.favouriteOverride = { trackId: trackId, liked: liked, at: Date.now() };
        self.emitCurrentTrackFavourite(trackId, liked, seq, state.uri);
    }).fail(function (err) {
        if (self.logger && self.logger.warn) {
            self.logger.warn('Unable to check Yandex Music like state: ' + (err && err.message ? err.message : err));
        }
    });
};

// volumioPushState callback
yandexMusic.prototype.onPushState = function (state) {
    var self = this;

    if (state && typeof state === 'object') {
        self.lastPlaybackState = state;
    }

    // Volumio 3 increasePlaybackTimer set isConsume to false,
    // and prefetched track does not display metadata
    if (self.positionAtPrefetch >= 0) {
        if (state && state.service == 'yam') {
            self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
            self.positionAtPrefetch = -1;
        }
    }

    if (state && state.service == 'yam') {
        self.addDiagnosticLog('pushState', { uri: state.uri, position: self.commandRouter.stateMachine.currentPosition });
    }
    self.syncPlayingTrack(state);
    self.refreshCurrentTrackFavourite(state);
};

// Seek
yandexMusic.prototype.seek = function (timepos) {
    var self = this;

    return self.mpdPlugin.seek(timepos);
};

// Stop
yandexMusic.prototype.stop = function() {
    var self = this;

    self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
    return self.mpdPlugin.stop();
};

// Pause
yandexMusic.prototype.pause = function() {
    var self = this;

    self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
    return self.mpdPlugin.pause();
};

// Resume
yandexMusic.prototype.resume = function () {
    var self = this;

    self.commandRouter.stateMachine.setConsumeUpdateService('mpd');
    return self.mpdPlugin.resume();
};

// Next
yandexMusic.prototype.next = function() {
    var self = this;
    var sm = self.commandRouter.stateMachine;
    var pos = sm.currentPosition;
    var queue = sm.getQueue() || [];

    // Always advance the core queue: MPD only holds current + prefetched
    // item(s), so MPD `next` would desync the queue and the UI order.
    self.addDiagnosticLog('next called', { position: pos, queue: queue.length, mpdItems: self.mpdPlaylistCount });
    if (pos + 1 < queue.length) {
        return sm.play(pos + 1);
    }
    return libQ.resolve();
}

// Previous
yandexMusic.prototype.previous = function() {
    var self = this;
    var sm = self.commandRouter.stateMachine;
    var pos = sm.currentPosition;

    // MPD playlist is cleared/consumed on every track, so going back has to come from the core queue.
    self.addDiagnosticLog('previous called', { position: pos, queue: (sm.getQueue() || []).length });
    if (pos > 0) {
        return sm.play(pos - 1);
    }
    return self.mpdPlugin.seek(0);
}

// Get state
yandexMusic.prototype.getState = function() {
};

//Parse state
yandexMusic.prototype.parseState = function(sState) {
};

// Announce updated State
yandexMusic.prototype.pushState = function(state) {
    return this.commandRouter.servicePushState(state, 'yam');
};

yandexMusic.prototype.explodeUri = function(curUri) {
    var self = this;

    // No wait for it
    self.checkUid();

    var response;
    var uriParts = curUri.split('/');

    if (curUri.startsWith('yam')) {
        if (curUri.startsWith('yam/track/')) {
            var cachedSong = self.knownTrackItems[curUri];
            if (cachedSong) {
                response = libQ.resolve([Object.assign({}, cachedSong)]);
            } else {
                var track_id = uriParts.pop();
                var ids = track_id.split('@');
                var playlist_id = (ids.length > 1) ? ids[1] : '';
                var p = self.playlists[playlist_id];
                if (!p) {
                    p = new playlist(self.client, self.uid);
                }
                response = p.explodeTrack(curUri);
            }
        } else if (curUri.startsWith('yam/myplaylists')) {
            var defer = libQ.defer();
            self.client.user.getPlayLists(self.uid).then(function (resp) {
                var promises = [];
                for (var i = 0; i < resp.result.length; ++i) {
                    var id = resp.result[i].uid + ':' + resp.result[i].kind;
                    if (!self.playlists[id]) {
                        self.playlists[id] = new playlist(self.client, self.uid, id, 'playlist', self.logger);
                    }
                    promises.push(self.playlists[id].fetch());
                }
                libQ.all(promises).then(function (playlist_tracks) {
                    var tracks = [];
                    for (var i = 0; i < playlist_tracks.length; ++i) {
                        tracks = tracks.concat(playlist_tracks[i]);
                    }
                    defer.resolve(tracks);
                }).fail(function (err) {
                    defer.reject(new Error(err));
                });
            }).catch(function (err) {
                defer.reject(new Error(err));
            });
            response = defer.promise;
        } else if (curUri.startsWith('yam/radio/')) {
            var playlist_id = uriParts.pop();
            if (!self.playlists[playlist_id]) {
                self.playlists[playlist_id] = new playlist(self.client, self.uid, playlist_id, 'radio', self.logger);
            }
            response = self.playlists[playlist_id].fetch();
        } else if (curUri.startsWith('yam/playlist/')) {
            var playlist_id = uriParts.pop();
            if (!self.playlists[playlist_id]) {
                self.playlists[playlist_id] = new playlist(self.client, self.uid, playlist_id, 'playlist', self.logger);
            }
            response = self.playlists[playlist_id].fetch();
        } else if (curUri.startsWith('yam/artist/')) {
            var defer = libQ.defer();
            var playlist_id = uriParts.pop();
            var internal_id = 'a' + playlist_id;
            if (!self.playlists[internal_id]) {
                self.playlists[internal_id] = new playlist(self.client, self.uid, playlist_id, 'artist', self.logger);
            }
            self.playlists[internal_id].fetch().then(function (albums) {
                var promises = [];
                for (var i = 0; i < albums.length; ++i) {
                    var id = albums[i].id;
                    if (!self.playlists[id]) {
                        self.playlists[id] = new playlist(self.client, self.uid, id, 'album', self.logger);
                    }
                    promises.push(self.playlists[id].fetch());
                }
                libQ.all(promises).then(function (album_tracks) {
                    var tracks = [];
                    for (var i = 0; i < album_tracks.length; ++i) {
                        tracks = tracks.concat(album_tracks[i]);
                    }
                    defer.resolve(tracks);
                }).fail(function (err) {
                    defer.reject(new Error(err));
                });
            }).fail(function (err) {
                defer.reject(new Error(err));
            });
            response = defer.promise;
        } else if (curUri.startsWith('yam/album/')) {
            var playlist_id = uriParts.pop();
            if (!self.playlists[playlist_id]) {
                self.playlists[playlist_id] = new playlist(self.client, self.uid, playlist_id, 'album', self.logger);
            }
            response = self.playlists[playlist_id].fetch();
        } else {
            response = libQ.reject();
        }
    } else {
        response = libQ.reject();
    }

    return response;
};

yandexMusic.prototype.getAlbumArt = function (data, path) {

    var artist, album;

    if (data != undefined && data.path != undefined) {
        path = data.path;
    }

    var web;

    if (data != undefined && data.artist != undefined) {
        artist = data.artist;
        if (data.album != undefined)
            album = data.album;
        else album = data.artist;

        web = '?web=' + nodetools.urlEncode(artist) + '/' + nodetools.urlEncode(album) + '/large'
    }

    var url = '/albumart';

    if (web != undefined)
        url = url + web;

    if (web != undefined && path != undefined)
        url = url + '&';
    else if (path != undefined)
        url = url + '?';

    if (path != undefined)
        url = url + 'path=' + nodetools.urlEncode(path);

    return url;
};

yandexMusic.prototype.search = function (query) {
    return this._search(query.value, 'all');
};

yandexMusic.prototype.registerSearchTracks = function (items) {
    var self = this;
    (items || []).forEach(function (item) {
        if (!item || !item.uri || item.type !== 'song') return;
        self.knownTrackItems[item.uri] = item;
    });
    var keys = Object.keys(self.knownTrackItems);
    while (keys.length > 500) {
        delete self.knownTrackItems[keys.shift()];
    }
};

// Search returns an array of homogeneous lists: Volumio sends the whole list
// when a song is clicked, so mixing artists/albums/songs in one list would put
// them into the queue and break playback. Separate lists also make the
// "Artists" section explicit for navigating to an artist.
yandexMusic.prototype._search = function (text, type) {
    var self = this;
    var defer = libQ.defer();

    self.client.search.search(text, 0, type, false).then(function (resp) {
        var result = resp.result || {};
        var p = new playlist(self.client, self.uid);
        var lists = [];
        var best = result.best;

        function addList(title, items, views) {
            if (!items || !items.length) return;
            lists.push({
                title: title,
                icon: 'fa fa-music',
                availableListViews: views || ['list'],
                items: items
            });
        }

        // Best match can be an artist, album, track or playlist.
        var bestItem = null;
        if (best && best.type == 'artist') bestItem = p.artistToArtist(best.result);
        else if (best && best.type == 'album') bestItem = p.albumToAlbum(best.result);
        else if (best && best.type == 'track') bestItem = p.trackToSong(best.result, false, false, false);
        else if (best && best.type == 'playlist') bestItem = p.landingToPlaylist(best.result);
        if (bestItem) addList(self.getI18n('SEARCH_BEST_SECTION'), [bestItem], ['list']);

        var artistResults = (result.artists && result.artists.results) || [];
        var trackResults = (result.tracks && result.tracks.results) || [];
        var albumResults = (result.albums && result.albums.results) || [];
        var playlistResults = (result.playlists && result.playlists.results) || [];

        // Artists section includes artists from found tracks/albums too:
        // song searches often return the track artist in tracks but not in
        // artists.results, and there was no way to open that artist.
        var seenArtists = {};
        var artistItems = [];
        var MAX_SEARCH_ARTISTS = 25;
        function addArtist(artist) {
            if (!artist || artist.id === undefined || artist.id === null) return;
            if (artistItems.length >= MAX_SEARCH_ARTISTS) return;
            var id = String(artist.id);
            if (seenArtists[id]) return;
            seenArtists[id] = true;
            artistItems.push(p.artistToArtist(artist));
        }
        // Best-match artist(s) first, then Yandex artists results, then
        // artists of found tracks/albums (so song searches can open the artist).
        if (best && best.type == 'artist') addArtist(best.result);
        if (best && (best.type == 'track' || best.type == 'album')) {
            ((best.result && best.result.artists) || []).forEach(addArtist);
        }
        artistResults.forEach(addArtist);
        trackResults.forEach(function (track) {
            (track.artists || []).forEach(addArtist);
        });
        albumResults.forEach(function (album) {
            (album.artists || []).forEach(addArtist);
        });
        addList(self.getI18n('SEARCH_ARTISTS_SECTION'), artistItems, ['grid', 'list']);

        var albumItems = albumResults.map(function (x) { return p.albumToAlbum(x); });
        addList(self.getI18n('SEARCH_ALBUMS_SECTION'), albumItems, ['grid', 'list']);

        var playlistItems = playlistResults.map(function (x) { return p.landingToPlaylist(x); });
        addList(self.getI18n('SEARCH_PLAYLISTS_SECTION'), playlistItems, ['grid', 'list']);

        var songItems = trackResults.map(function (x) { return p.trackToSong(x, false, false, false); });
        addList(self.getI18n('SEARCH_SONGS_SECTION'), songItems, ['list']);
        self.registerSearchTracks(songItems);

        var allItems = [];
        lists.forEach(function (list) { allItems = allItems.concat(list.items); });
        p.markFavouriteStates(allItems).then(function () {
            defer.resolve(lists);
        }).fail(function () {
            defer.resolve(lists);
        });
    }).catch(function (err) {
        defer.reject(new Error());
    });

    return defer.promise;
};

yandexMusic.prototype.goto = function(data){
    var self = this;
    var defer = libQ.defer();

    self._search(data.value, data.type).then(function (data) {
        var response = {
            navigation: {
                lists: Array.isArray(data) ? data : [data]
            }
        };
        defer.resolve(response);
    }).fail(function (err) {
        defer.reject(new Error());
    });

    return defer.promise;
};
