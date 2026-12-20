'use strict';

var libQ = require('kew');
var util = require('util');

function Playlist(client, user_id, playlist_id, type, logger) {
    var self = this;

    self.client = client;
    self.user_id = user_id;
    self.playlist_id = playlist_id;
    self.type = type;
    self.logger = logger;
    self.title = '';
    self.tracks = [];
    self.trackByUri = {};
    self.batch_id = 0;
    self.new_tracks = [];
    self.lastRadioQueue = '';
    self.radioStarted = false;
};

// Cache the likes library briefly so every browse result can carry the
// favourite flag Volumio uses to draw the heart. The cache lives on the
// authenticated client, so it is shared by playlist objects for this account
// and invalidated after a like/unlike.
Playlist.prototype.getLikedTrackIds = function() {
    var self = this;
    if (!self.user_id) {
        return libQ.resolve({});
    }
    var now = Date.now();
    var cache = self.client._yamLikedTrackCache;
    if (cache && cache.userId == String(self.user_id) && cache.expiresAt > now) {
        return libQ.resolve(cache.ids);
    }
    var defer = libQ.defer();
    self.client.tracks.getLikedTracksIds(self.user_id).then(function(resp) {
        var result = (resp || {}).result || resp || {};
        var library = result.library || result;
        var liked = Array.isArray(library.tracks) ? library.tracks :
            (Array.isArray(result.tracks) ? result.tracks : []);
        var ids = {};
        liked.forEach(function(item) {
            var track = item && item.track ? item.track : item;
            var id = track && (track.id || track.trackId || track.track_id);
            if (id === undefined || id === null || id === '') return;
            id = String(id);
            ids[id] = true;
            // Some API/client versions include the album id in the track id.
            ids[id.split(':')[0]] = true;
        });
        self.client._yamLikedTrackCache = {
            userId: String(self.user_id),
            expiresAt: Date.now() + 60000,
            ids: ids
        };
        defer.resolve(ids);
    }, function(err) {
        defer.reject(err);
    });
    return defer.promise;
};

Playlist.prototype.markFavouriteStates = function(items) {
    var self = this;
    return self.getLikedTrackIds().then(function(ids) {
        (items || []).forEach(function(item) {
            if (!item || !item.uri) return;
            var match = item.uri.match(/^yam\/track\/([^/?#]+)/);
            if (!match) return;
            var id = match[1].split('@')[0].split(':')[0];
            item.favourite = !!ids[id];
        });
        return items;
    }).fail(function(err) {
        if (self.logger && self.logger.warn) {
            self.logger.warn('Unable to load Yandex likes for browse display: ' + (err && err.message ? err.message : err));
        }
        return items;
    });
};

function getCoverUri(uriTemplate, size) {
    if (uriTemplate) {
        return `https://${uriTemplate.replace('%%', `${size}x${size}`)}`;
    } else {
        return '/albumart?sourceicon=music_service/yam/icons/track.png';
    }
}

Playlist.prototype.trackToSong = function(track, album, artist, playlist_id) {
    var self = this;
    var alb = album ? album : (track.albums[0] ? track.albums[0] : false);
    var art = artist ? artist : (track.artists[0] ? track.artists[0] : false);
    var id = alb ? (track.id + ':' + alb.id) : track.id;
    if (playlist_id) {
        id = id + '@' + playlist_id;
    }
    var song = {
        id: id,
        service: 'yam',
        type: 'song',
        name: track.title,
        title: track.title,
        album: alb ? alb.title : '',
        artist: art ? art.name : '',
        duration: Math.round(track.durationMs / 1000),
        albumart: album ? getCoverUri(album.coverUri, 200) : getCoverUri(track.coverUri, 200),
        uri: 'yam/track/' + id,
        samplerate: '',
        bitdepth: '',
        trackType: ''
    };
    self.trackByUri[song.uri] = song;
    return song;
};


Playlist.prototype.landingToPlaylist = function(landing) {
    var id = landing.uid + ':' + landing.kind;
    var cover = landing.cover || {};
    var cover_uri = (cover.uri) ? cover.uri : (
        (cover.itemsUri && cover.itemsUri[0]) ? cover.itemsUri[0] : ''
    );
    return {
        id: id,
        service: 'yam',
        type: 'playlist',
        name: landing.title,
        title: landing.title,
        duration: (landing.durationMs) ? Math.ceil(landing.durationMs / 1000) : 0,
        albumart: (cover_uri) ? getCoverUri(cover_uri, 200) : '/albumart?sourceicon=music_service/yam/icons/playlist.png',
        uri: 'yam/playlist/' + id,
    };
};

Playlist.prototype.albumToAlbum = function(landing) {
    var id = landing.id;
    return {
        id: id,
        service: 'yam',
        type: 'folder',
        name: landing.title,
        title: landing.title,
        album: landing.title,
        artist: landing.artists[0] ? landing.artists[0].name : '',
        albumart: getCoverUri(landing.coverUri, 200),
        uri: 'yam/album/' + id,
    };
};

Playlist.prototype.artistToArtist = function(artist) {
    var id = artist.id;
    return {
        id: id,
        service: 'yam',
        type: 'folder',
        name: artist.name,
        title: artist.name,
        artist: artist.name,
        albumart: (artist.cover) ? getCoverUri(artist.cover.uri, 200) : '/albumart?sourceicon=music_service/yam/icons/artist.png',
        uri: 'yam/artist/' + id,
    };
};

Playlist.prototype.stationToRadio = function(station) {
    var id = station.id.type + ':' + station.id.tag;
    return {
        id: id,
        service: 'yam',
        type: 'playlist',
        name: station.name,
        title: station.name,
        artist: '',
        album: '',
        albumart: getCoverUri(station.fullImageUrl, 200),
        uri: 'yam/radio/' + id,
    };
};

Playlist.prototype.genreToFolder = function(genre) {
    var image = '';
    if (genre && genre.images) {
        image = genre.images['208x208'] || genre.images['300x300'] || '';
        image = image.replace(/^http:/, 'https:');
    }
    return {
        id: genre.id,
        service: 'yam',
        type: 'folder',
        name: genre.title,
        title: genre.title,
        album: '',
        artist: '',
        albumart: image || '/albumart?sourceicon=music_service/yam/icons/playlist.png',
        uri: 'yam/genre/' + genre.id
    };
};

Playlist.prototype.fetch = function() {
    var self = this;

    if (self.type == 'radio') {
        return self.fetchRadio();
    }

    if (self.tracks.length != 0) 
        return libQ.resolve(self.tracks);

    if (self.type == 'playlist') {
        return self.fetchPlaylist();
    }

    if (self.type == 'artist') {
        return self.fetchArtist();
    }

    if (self.type == 'album') {
        return self.fetchAlbum();
    }

    return libQ.reject(new Error('unknown_type'));
};

// Merge one or more rotor responses into self.tracks. Duplicates are dropped
// because a station may return overlapping tracks between batches.
Playlist.prototype.ingestStationResponses = function(responses) {
    var self = this;
    var newTracks = [];
    var lastQueue = '';

    for (var r = 0; r < responses.length; ++r) {
        var result = (responses[r] && responses[r].result) || {};
        if (r === 0 && result.batchId) self.batch_id = result.batchId;
        var sequence = Array.isArray(result.sequence) ? result.sequence : [];
        if (sequence.length) {
            var lastTrack = sequence[sequence.length - 1].track;
            if (lastTrack) {
                var lastId = lastTrack.realId || lastTrack.id;
                if (lastId !== undefined && lastId !== null) lastQueue = String(lastId);
            }
        }
        for (var i = 0; i < sequence.length; ++i) {
            var song = self.trackToSong(sequence[i].track, false, false, self.playlist_id);
            var exists = self.tracks.some(function (x) { return x.uri === song.uri; });
            if (!exists) {
                self.tracks.push(song);
                newTracks.push(song);
            }
        }
    }
    if (lastQueue) self.lastRadioQueue = lastQueue;
    self.new_tracks = newTracks;
    return self.tracks;
};

Playlist.prototype.runRadioStarted = function (callback) {
    var self = this;
    if (self.radioStarted) {
        callback();
        return;
    }
    self.radioStarted = true;
    self.client.rotor.sendStationFeedback(self.playlist_id, {
        type: 'radioStarted',
        timestamp: new Date().toISOString(),
        from: 'YandexMusicDesktopAppWindows'
    }, self.batch_id || undefined).then(callback, callback);
};

// One batch (5 tracks) for playback refill.
Playlist.prototype.fetchRadio = function() {
    var self = this;
    var defer = libQ.defer();

    self.runRadioStarted(function () {
        self.client.rotor.getStationTracks(self.playlist_id, true, self.lastRadioQueue || undefined).then(function (resp) {
            defer.resolve(self.ingestStationResponses([resp]));
        }, function (err) {
            defer.reject(new Error(err));
        });
    });

    return defer.promise;
};

// Radio station browse page: one rotor call returns only 5 tracks, so fire
// several batches in parallel and show the deduplicated pool (scrollable).
Playlist.prototype.fetchRadioPool = function (batchCount) {
    var self = this;
    var defer = libQ.defer();
    var n = Math.max(1, batchCount || 10);

    self.runRadioStarted(function () {
        var responses = new Array(n);
        var pending = n;
        var failed = false;
        var queue = self.lastRadioQueue || undefined;

        for (var i = 0; i < n; ++i) {
            (function (idx) {
                self.client.rotor.getStationTracks(self.playlist_id, true, queue).then(function (resp) {
                    responses[idx] = resp;
                    if (--pending === 0 && !failed) {
                        defer.resolve(self.ingestStationResponses(responses));
                    }
                }, function (err) {
                    if (!failed) {
                        failed = true;
                        defer.reject(new Error(err));
                    }
                });
            })(i);
        }
    });

    return defer.promise;
};

Playlist.prototype.fetchPlaylist = function() {
    var self = this;
    var defer = libQ.defer();

    var ids = self.playlist_id.split(':');
    var user_id = (ids.length > 1) ? ids[0] : self.user_id;
    var kind = (ids.length > 1) ? ids[1] : ids[0];

    self.client.playlists.getPlaylistById(user_id, kind).then(function (resp) {
        if (resp.result.title) self.title = resp.result.title;
        self.tracks = resp.result.tracks.map(function (x) { return self.trackToSong(x.track, false, false, self.playlist_id); });
        defer.resolve(self.tracks);
    }).catch(function (err) {
        defer.reject(new Error(err));
    });

    return defer.promise;
};

function formatDuration(seconds) {
    seconds = Math.round(Number(seconds) || 0);
    if (!seconds) return '';
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    var s = seconds % 60;
    var ss = (s < 10 ? '0' : '') + s;
    if (h > 0) return h + ':' + (m < 10 ? '0' : '') + m + ':' + ss;
    return m + ':' + ss;
}

Playlist.prototype.fetchArtist = function() {
    var self = this;
    var defer = libQ.defer();

    self.client.artists.getArtistsBriefInfo(self.playlist_id).then(function (resp) {
        self.artist = resp.result.artist || {};
        self.title = self.artist.name || self.title;
        self.client.artists.getArtistsDirectAlbums(self.playlist_id, 0, 100, 'year').then(function (resp) {
            self.tracks = resp.result.albums.map(function (x) { return self.albumToAlbum(x); });
            defer.resolve(self.tracks);
        }).catch(function (err) {
            defer.reject(new Error(err));
        });
    }).catch(function (err) {
        defer.reject(new Error(err));
    });

    return defer.promise;
};

Playlist.prototype.fetchAlbum = function() {
    var self = this;
    var defer = libQ.defer();

    self.client.albums.getAlbumsWithTracks(self.playlist_id).then(function (resp) {
        self.title = resp.result.title;
        var album = resp.result;
        self.album = album;
        var artist = (resp.result.artists[0]) ? resp.result.artists[0] : false;
        var tracks = [];
        for (var i = 0; i < resp.result.volumes.length; ++i) {
            var v = resp.result.volumes[i].map(function (x) { return self.trackToSong(x, album, artist, self.playlist_id); });
            tracks = tracks.concat(v);
        }
        self.albumDuration = tracks.reduce(function (sum, item) { return sum + (Number(item.duration) || 0); }, 0);
        self.tracks = tracks;
        defer.resolve(self.tracks);
    }).catch(function (err) {
        defer.reject(new Error(err));
    });

    return defer.promise;
};

Playlist.prototype.albumInfo = function() {
    var self = this;
    var album = self.album || {};
    var artists = album.artists || [];
    var artistNames = artists.map(function (a) { return a.name; }).filter(Boolean).join(', ');
    var cover = album.coverUri || (album.cover && album.cover.uri) || '';
    var title = album.title || self.title;
    return {
        uri: 'yam/album/' + (album.id || self.playlist_id),
        service: 'yam',
        type: 'album',
        title: title,
        album: title,
        artist: artistNames,
        albumart: cover ? getCoverUri(cover, 400) : '/albumart?sourceicon=music_service/yam/icons/album.png',
        year: album.year ? String(album.year) : '',
        genre: album.genre || '',
        duration: formatDuration(self.albumDuration)
    };
};

Playlist.prototype.artistInfo = function() {
    var self = this;
    var artist = self.artist || {};
    var cover = (artist.cover && artist.cover.uri) || artist.ogImage || '';
    var title = artist.name || self.title;
    return {
        uri: 'yam/artist/' + (artist.id || self.playlist_id),
        service: 'yam',
        type: 'artist',
        title: title,
        artist: title,
        albumart: cover ? getCoverUri(cover, 400) : '/albumart?sourceicon=music_service/yam/icons/artist.png'
    };
};

var PLAYLIST_PAGE_SIZE = 100;
Playlist.prototype.pageSize = PLAYLIST_PAGE_SIZE;

// Load only playlist metadata and short track ids (rich-tracks=false): for a
// large playlist (e.g. likes with thousands of tracks) the full payload is
// tens of megabytes and freezes the Volumio UI if returned in one response.
Playlist.prototype.fetchPlaylistIndex = function() {
    var self = this;
    if (self.shortTracks) {
        return libQ.resolve(self.shortTracks);
    }
    var ids = self.playlist_id.split(':');
    var user_id = (ids.length > 1) ? ids[0] : self.user_id;
    var kind = (ids.length > 1) ? ids[1] : ids[0];
    var defer = libQ.defer();

    self.client.request.request({
        method: 'GET',
        url: '/users/{userId}/playlists/{kind}',
        path: { userId: user_id, kind: kind },
        query: { 'rich-tracks': false }
    }).then(function (resp) {
        var result = (resp && resp.result) || {};
        if (result.title) self.title = result.title;
        self.shortTracks = Array.isArray(result.tracks) ? result.tracks : [];
        self.trackCount = result.trackCount || self.shortTracks.length;
        defer.resolve(self.shortTracks);
    }, function (err) {
        defer.reject(err);
    });
    return defer.promise;
};

Playlist.prototype.fetchPage = function(page) {
    var self = this;
    var pageIndex = Math.max(0, Number(page) || 0);
    return self.fetchPlaylistIndex().then(function (shorts) {
        var start = pageIndex * PLAYLIST_PAGE_SIZE;
        var slice = shorts.slice(start, start + PLAYLIST_PAGE_SIZE);
        if (!slice.length) {
            return libQ.resolve([]);
        }
        var trackIds = slice.map(function (item) { return String(item.id); });
        var defer = libQ.defer();
        self.client.tracks.getTracks({ 'track-ids': trackIds }).then(function (resp) {
            var byId = {};
            (resp.result || []).forEach(function (track) {
                byId[String(track.id)] = track;
            });
            var songs = [];
            slice.forEach(function (item) {
                var track = byId[String(item.id)];
                if (track) songs.push(self.trackToSong(track, false, false, self.playlist_id));
            });
            defer.resolve(songs);
        }, function (err) {
            defer.reject(err);
        });
        return defer.promise;
    });
};

Playlist.prototype.explodeTrack = function(uri) {
    var self = this
    var defer = libQ.defer()

    var track = self.trackByUri[uri] || self.tracks.find(function (x) { return x.uri == uri; });
    if (track) {
        defer.resolve([track]);
    } else {
        var uriParts = uri.split('/');
        var track_id = uriParts.pop();
        var ids = track_id.split('@');
        var playlist_id = self.playlist_id || ids[1] || false;
        self.client.tracks.getTracks({
            'track-ids': [ids[0]],
            'with_positions': false
        }).then(function (resp) {
            var tracks = resp.result.map(function (x) { return self.trackToSong(x, false, false, playlist_id); });
            defer.resolve(tracks);
        }, function (err) {
            defer.reject(new Error(err));
        });
    }

    return defer.promise;
};

Playlist.prototype.onStartTrack = function(track_id) {
    var self = this
    var defer = libQ.defer();

    if (self.type == 'radio' && self.playlist_id) {
        var ids = track_id.split('@');
        track_id = ids[0];
        self.client.rotor.sendStationFeedback(self.playlist_id, {
            type: 'trackStarted',
            timestamp: new Date().toISOString(),
            trackId: track_id,
        }, self.batch_id).then(function (resp) {
            defer.resolve();
        }).catch(function (err) {
            defer.reject(new Error(err));
        });
    } else {
        defer.resolve();
    }

    return defer.promise;
};

Playlist.prototype.onEndTrack = function(track_id, played, is_finished) {
    var self = this
    var defer = libQ.defer();

    if (self.type == 'radio' && self.playlist_id) {
        var ids = track_id.split('@');
        track_id = ids[0];
        self.client.rotor.sendStationFeedback(self.playlist_id, {
            type: (is_finished) ? 'trackFinished' : 'skip',
            timestamp: new Date().toISOString(),
            trackId: track_id,
            totalPlayedSeconds: played,
        }, self.batch_id).then(function (resp) {
            defer.resolve();
        }).catch(function (err) {
            defer.reject(new Error(err));
        });
    } else {
        defer.resolve();
    }

    return defer.promise;
};

module.exports = Playlist;
