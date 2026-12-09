import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf, __hasOwnProp = Object.prototype.hasOwnProperty;
var __require = /* @__PURE__ */ ((x) => typeof require < "u" ? require : typeof Proxy < "u" ? new Proxy(x, {
  get: (a, b) => (typeof require < "u" ? require : a)[b]
}) : x)(function(x) {
  if (typeof require < "u") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});
var __commonJS = (cb, mod) => function() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from == "object" || typeof from == "function")
    for (let key of __getOwnPropNames(from))
      !__hasOwnProp.call(to, key) && key !== except && __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: !0 }) : target,
  mod
));

// node_modules/graceful-fs/polyfills.js
var require_polyfills = __commonJS({
  "node_modules/graceful-fs/polyfills.js"(exports, module) {
    var constants = __require("constants"), origCwd = process.cwd, cwd = null, platform = process.env.GRACEFUL_FS_PLATFORM || process.platform;
    process.cwd = function() {
      return cwd || (cwd = origCwd.call(process)), cwd;
    };
    try {
      process.cwd();
    } catch {
    }
    typeof process.chdir == "function" && (chdir = process.chdir, process.chdir = function(d) {
      cwd = null, chdir.call(process, d);
    }, Object.setPrototypeOf && Object.setPrototypeOf(process.chdir, chdir));
    var chdir;
    module.exports = patch;
    function patch(fs9) {
      constants.hasOwnProperty("O_SYMLINK") && process.version.match(/^v0\.6\.[0-2]|^v0\.5\./) && patchLchmod(fs9), fs9.lutimes || patchLutimes(fs9), fs9.chown = chownFix(fs9.chown), fs9.fchown = chownFix(fs9.fchown), fs9.lchown = chownFix(fs9.lchown), fs9.chmod = chmodFix(fs9.chmod), fs9.fchmod = chmodFix(fs9.fchmod), fs9.lchmod = chmodFix(fs9.lchmod), fs9.chownSync = chownFixSync(fs9.chownSync), fs9.fchownSync = chownFixSync(fs9.fchownSync), fs9.lchownSync = chownFixSync(fs9.lchownSync), fs9.chmodSync = chmodFixSync(fs9.chmodSync), fs9.fchmodSync = chmodFixSync(fs9.fchmodSync), fs9.lchmodSync = chmodFixSync(fs9.lchmodSync), fs9.stat = statFix(fs9.stat), fs9.fstat = statFix(fs9.fstat), fs9.lstat = statFix(fs9.lstat), fs9.statSync = statFixSync(fs9.statSync), fs9.fstatSync = statFixSync(fs9.fstatSync), fs9.lstatSync = statFixSync(fs9.lstatSync), fs9.chmod && !fs9.lchmod && (fs9.lchmod = function(path9, mode, cb) {
        cb && process.nextTick(cb);
      }, fs9.lchmodSync = function() {
      }), fs9.chown && !fs9.lchown && (fs9.lchown = function(path9, uid, gid, cb) {
        cb && process.nextTick(cb);
      }, fs9.lchownSync = function() {
      }), platform === "win32" && (fs9.rename = typeof fs9.rename != "function" ? fs9.rename : (function(fs$rename) {
        function rename(from, to, cb) {
          var start = Date.now(), backoff = 0;
          fs$rename(from, to, function CB(er) {
            if (er && (er.code === "EACCES" || er.code === "EPERM" || er.code === "EBUSY") && Date.now() - start < 6e4) {
              setTimeout(function() {
                fs9.stat(to, function(stater, st) {
                  stater && stater.code === "ENOENT" ? fs$rename(from, to, CB) : cb(er);
                });
              }, backoff), backoff < 100 && (backoff += 10);
              return;
            }
            cb && cb(er);
          });
        }
        return Object.setPrototypeOf && Object.setPrototypeOf(rename, fs$rename), rename;
      })(fs9.rename)), fs9.read = typeof fs9.read != "function" ? fs9.read : (function(fs$read) {
        function read(fd, buffer, offset, length, position, callback_) {
          var callback;
          if (callback_ && typeof callback_ == "function") {
            var eagCounter = 0;
            callback = function(er, _, __) {
              if (er && er.code === "EAGAIN" && eagCounter < 10)
                return eagCounter++, fs$read.call(fs9, fd, buffer, offset, length, position, callback);
              callback_.apply(this, arguments);
            };
          }
          return fs$read.call(fs9, fd, buffer, offset, length, position, callback);
        }
        return Object.setPrototypeOf && Object.setPrototypeOf(read, fs$read), read;
      })(fs9.read), fs9.readSync = typeof fs9.readSync != "function" ? fs9.readSync : /* @__PURE__ */ (function(fs$readSync) {
        return function(fd, buffer, offset, length, position) {
          for (var eagCounter = 0; ; )
            try {
              return fs$readSync.call(fs9, fd, buffer, offset, length, position);
            } catch (er) {
              if (er.code === "EAGAIN" && eagCounter < 10) {
                eagCounter++;
                continue;
              }
              throw er;
            }
        };
      })(fs9.readSync);
      function patchLchmod(fs10) {
        fs10.lchmod = function(path9, mode, callback) {
          fs10.open(
            path9,
            constants.O_WRONLY | constants.O_SYMLINK,
            mode,
            function(err, fd) {
              if (err) {
                callback && callback(err);
                return;
              }
              fs10.fchmod(fd, mode, function(err2) {
                fs10.close(fd, function(err22) {
                  callback && callback(err2 || err22);
                });
              });
            }
          );
        }, fs10.lchmodSync = function(path9, mode) {
          var fd = fs10.openSync(path9, constants.O_WRONLY | constants.O_SYMLINK, mode), threw = !0, ret;
          try {
            ret = fs10.fchmodSync(fd, mode), threw = !1;
          } finally {
            if (threw)
              try {
                fs10.closeSync(fd);
              } catch {
              }
            else
              fs10.closeSync(fd);
          }
          return ret;
        };
      }
      function patchLutimes(fs10) {
        constants.hasOwnProperty("O_SYMLINK") && fs10.futimes ? (fs10.lutimes = function(path9, at, mt, cb) {
          fs10.open(path9, constants.O_SYMLINK, function(er, fd) {
            if (er) {
              cb && cb(er);
              return;
            }
            fs10.futimes(fd, at, mt, function(er2) {
              fs10.close(fd, function(er22) {
                cb && cb(er2 || er22);
              });
            });
          });
        }, fs10.lutimesSync = function(path9, at, mt) {
          var fd = fs10.openSync(path9, constants.O_SYMLINK), ret, threw = !0;
          try {
            ret = fs10.futimesSync(fd, at, mt), threw = !1;
          } finally {
            if (threw)
              try {
                fs10.closeSync(fd);
              } catch {
              }
            else
              fs10.closeSync(fd);
          }
          return ret;
        }) : fs10.futimes && (fs10.lutimes = function(_a, _b, _c, cb) {
          cb && process.nextTick(cb);
        }, fs10.lutimesSync = function() {
        });
      }
      function chmodFix(orig) {
        return orig && function(target, mode, cb) {
          return orig.call(fs9, target, mode, function(er) {
            chownErOk(er) && (er = null), cb && cb.apply(this, arguments);
          });
        };
      }
      function chmodFixSync(orig) {
        return orig && function(target, mode) {
          try {
            return orig.call(fs9, target, mode);
          } catch (er) {
            if (!chownErOk(er)) throw er;
          }
        };
      }
      function chownFix(orig) {
        return orig && function(target, uid, gid, cb) {
          return orig.call(fs9, target, uid, gid, function(er) {
            chownErOk(er) && (er = null), cb && cb.apply(this, arguments);
          });
        };
      }
      function chownFixSync(orig) {
        return orig && function(target, uid, gid) {
          try {
            return orig.call(fs9, target, uid, gid);
          } catch (er) {
            if (!chownErOk(er)) throw er;
          }
        };
      }
      function statFix(orig) {
        return orig && function(target, options, cb) {
          typeof options == "function" && (cb = options, options = null);
          function callback(er, stats) {
            stats && (stats.uid < 0 && (stats.uid += 4294967296), stats.gid < 0 && (stats.gid += 4294967296)), cb && cb.apply(this, arguments);
          }
          return options ? orig.call(fs9, target, options, callback) : orig.call(fs9, target, callback);
        };
      }
      function statFixSync(orig) {
        return orig && function(target, options) {
          var stats = options ? orig.call(fs9, target, options) : orig.call(fs9, target);
          return stats && (stats.uid < 0 && (stats.uid += 4294967296), stats.gid < 0 && (stats.gid += 4294967296)), stats;
        };
      }
      function chownErOk(er) {
        if (!er || er.code === "ENOSYS")
          return !0;
        var nonroot = !process.getuid || process.getuid() !== 0;
        return !!(nonroot && (er.code === "EINVAL" || er.code === "EPERM"));
      }
    }
  }
});

// node_modules/graceful-fs/legacy-streams.js
var require_legacy_streams = __commonJS({
  "node_modules/graceful-fs/legacy-streams.js"(exports, module) {
    var Stream = __require("stream").Stream;
    module.exports = legacy;
    function legacy(fs9) {
      return {
        ReadStream,
        WriteStream
      };
      function ReadStream(path9, options) {
        if (!(this instanceof ReadStream)) return new ReadStream(path9, options);
        Stream.call(this);
        var self = this;
        this.path = path9, this.fd = null, this.readable = !0, this.paused = !1, this.flags = "r", this.mode = 438, this.bufferSize = 64 * 1024, options = options || {};
        for (var keys = Object.keys(options), index = 0, length = keys.length; index < length; index++) {
          var key = keys[index];
          this[key] = options[key];
        }
        if (this.encoding && this.setEncoding(this.encoding), this.start !== void 0) {
          if (typeof this.start != "number")
            throw TypeError("start must be a Number");
          if (this.end === void 0)
            this.end = 1 / 0;
          else if (typeof this.end != "number")
            throw TypeError("end must be a Number");
          if (this.start > this.end)
            throw new Error("start must be <= end");
          this.pos = this.start;
        }
        if (this.fd !== null) {
          process.nextTick(function() {
            self._read();
          });
          return;
        }
        fs9.open(this.path, this.flags, this.mode, function(err, fd) {
          if (err) {
            self.emit("error", err), self.readable = !1;
            return;
          }
          self.fd = fd, self.emit("open", fd), self._read();
        });
      }
      function WriteStream(path9, options) {
        if (!(this instanceof WriteStream)) return new WriteStream(path9, options);
        Stream.call(this), this.path = path9, this.fd = null, this.writable = !0, this.flags = "w", this.encoding = "binary", this.mode = 438, this.bytesWritten = 0, options = options || {};
        for (var keys = Object.keys(options), index = 0, length = keys.length; index < length; index++) {
          var key = keys[index];
          this[key] = options[key];
        }
        if (this.start !== void 0) {
          if (typeof this.start != "number")
            throw TypeError("start must be a Number");
          if (this.start < 0)
            throw new Error("start must be >= zero");
          this.pos = this.start;
        }
        this.busy = !1, this._queue = [], this.fd === null && (this._open = fs9.open, this._queue.push([this._open, this.path, this.flags, this.mode, void 0]), this.flush());
      }
    }
  }
});

// node_modules/graceful-fs/clone.js
var require_clone = __commonJS({
  "node_modules/graceful-fs/clone.js"(exports, module) {
    "use strict";
    module.exports = clone;
    var getPrototypeOf = Object.getPrototypeOf || function(obj) {
      return obj.__proto__;
    };
    function clone(obj) {
      if (obj === null || typeof obj != "object")
        return obj;
      if (obj instanceof Object)
        var copy = { __proto__: getPrototypeOf(obj) };
      else
        var copy = /* @__PURE__ */ Object.create(null);
      return Object.getOwnPropertyNames(obj).forEach(function(key) {
        Object.defineProperty(copy, key, Object.getOwnPropertyDescriptor(obj, key));
      }), copy;
    }
  }
});

// node_modules/graceful-fs/graceful-fs.js
var require_graceful_fs = __commonJS({
  "node_modules/graceful-fs/graceful-fs.js"(exports, module) {
    var fs9 = __require("fs"), polyfills = require_polyfills(), legacy = require_legacy_streams(), clone = require_clone(), util = __require("util"), gracefulQueue, previousSymbol;
    typeof Symbol == "function" && typeof Symbol.for == "function" ? (gracefulQueue = Symbol.for("graceful-fs.queue"), previousSymbol = Symbol.for("graceful-fs.previous")) : (gracefulQueue = "___graceful-fs.queue", previousSymbol = "___graceful-fs.previous");
    function noop() {
    }
    function publishQueue(context, queue2) {
      Object.defineProperty(context, gracefulQueue, {
        get: function() {
          return queue2;
        }
      });
    }
    var debug = noop;
    util.debuglog ? debug = util.debuglog("gfs4") : /\bgfs4\b/i.test(process.env.NODE_DEBUG || "") && (debug = function() {
      var m = util.format.apply(util, arguments);
      m = "GFS4: " + m.split(/\n/).join(`
GFS4: `), console.error(m);
    });
    fs9[gracefulQueue] || (queue = global[gracefulQueue] || [], publishQueue(fs9, queue), fs9.close = (function(fs$close) {
      function close(fd, cb) {
        return fs$close.call(fs9, fd, function(err) {
          err || resetQueue(), typeof cb == "function" && cb.apply(this, arguments);
        });
      }
      return Object.defineProperty(close, previousSymbol, {
        value: fs$close
      }), close;
    })(fs9.close), fs9.closeSync = (function(fs$closeSync) {
      function closeSync(fd) {
        fs$closeSync.apply(fs9, arguments), resetQueue();
      }
      return Object.defineProperty(closeSync, previousSymbol, {
        value: fs$closeSync
      }), closeSync;
    })(fs9.closeSync), /\bgfs4\b/i.test(process.env.NODE_DEBUG || "") && process.on("exit", function() {
      debug(fs9[gracefulQueue]), __require("assert").equal(fs9[gracefulQueue].length, 0);
    }));
    var queue;
    global[gracefulQueue] || publishQueue(global, fs9[gracefulQueue]);
    module.exports = patch(clone(fs9));
    process.env.TEST_GRACEFUL_FS_GLOBAL_PATCH && !fs9.__patched && (module.exports = patch(fs9), fs9.__patched = !0);
    function patch(fs10) {
      polyfills(fs10), fs10.gracefulify = patch, fs10.createReadStream = createReadStream, fs10.createWriteStream = createWriteStream;
      var fs$readFile = fs10.readFile;
      fs10.readFile = readFile;
      function readFile(path9, options, cb) {
        return typeof options == "function" && (cb = options, options = null), go$readFile(path9, options, cb);
        function go$readFile(path10, options2, cb2, startTime) {
          return fs$readFile(path10, options2, function(err) {
            err && (err.code === "EMFILE" || err.code === "ENFILE") ? enqueue([go$readFile, [path10, options2, cb2], err, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      var fs$writeFile = fs10.writeFile;
      fs10.writeFile = writeFile;
      function writeFile(path9, data, options, cb) {
        return typeof options == "function" && (cb = options, options = null), go$writeFile(path9, data, options, cb);
        function go$writeFile(path10, data2, options2, cb2, startTime) {
          return fs$writeFile(path10, data2, options2, function(err) {
            err && (err.code === "EMFILE" || err.code === "ENFILE") ? enqueue([go$writeFile, [path10, data2, options2, cb2], err, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      var fs$appendFile = fs10.appendFile;
      fs$appendFile && (fs10.appendFile = appendFile);
      function appendFile(path9, data, options, cb) {
        return typeof options == "function" && (cb = options, options = null), go$appendFile(path9, data, options, cb);
        function go$appendFile(path10, data2, options2, cb2, startTime) {
          return fs$appendFile(path10, data2, options2, function(err) {
            err && (err.code === "EMFILE" || err.code === "ENFILE") ? enqueue([go$appendFile, [path10, data2, options2, cb2], err, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      var fs$copyFile = fs10.copyFile;
      fs$copyFile && (fs10.copyFile = copyFile);
      function copyFile(src, dest, flags, cb) {
        return typeof flags == "function" && (cb = flags, flags = 0), go$copyFile(src, dest, flags, cb);
        function go$copyFile(src2, dest2, flags2, cb2, startTime) {
          return fs$copyFile(src2, dest2, flags2, function(err) {
            err && (err.code === "EMFILE" || err.code === "ENFILE") ? enqueue([go$copyFile, [src2, dest2, flags2, cb2], err, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      var fs$readdir = fs10.readdir;
      fs10.readdir = readdir;
      var noReaddirOptionVersions = /^v[0-5]\./;
      function readdir(path9, options, cb) {
        typeof options == "function" && (cb = options, options = null);
        var go$readdir = noReaddirOptionVersions.test(process.version) ? function(path10, options2, cb2, startTime) {
          return fs$readdir(path10, fs$readdirCallback(
            path10,
            options2,
            cb2,
            startTime
          ));
        } : function(path10, options2, cb2, startTime) {
          return fs$readdir(path10, options2, fs$readdirCallback(
            path10,
            options2,
            cb2,
            startTime
          ));
        };
        return go$readdir(path9, options, cb);
        function fs$readdirCallback(path10, options2, cb2, startTime) {
          return function(err, files) {
            err && (err.code === "EMFILE" || err.code === "ENFILE") ? enqueue([
              go$readdir,
              [path10, options2, cb2],
              err,
              startTime || Date.now(),
              Date.now()
            ]) : (files && files.sort && files.sort(), typeof cb2 == "function" && cb2.call(this, err, files));
          };
        }
      }
      if (process.version.substr(0, 4) === "v0.8") {
        var legStreams = legacy(fs10);
        ReadStream = legStreams.ReadStream, WriteStream = legStreams.WriteStream;
      }
      var fs$ReadStream = fs10.ReadStream;
      fs$ReadStream && (ReadStream.prototype = Object.create(fs$ReadStream.prototype), ReadStream.prototype.open = ReadStream$open);
      var fs$WriteStream = fs10.WriteStream;
      fs$WriteStream && (WriteStream.prototype = Object.create(fs$WriteStream.prototype), WriteStream.prototype.open = WriteStream$open), Object.defineProperty(fs10, "ReadStream", {
        get: function() {
          return ReadStream;
        },
        set: function(val) {
          ReadStream = val;
        },
        enumerable: !0,
        configurable: !0
      }), Object.defineProperty(fs10, "WriteStream", {
        get: function() {
          return WriteStream;
        },
        set: function(val) {
          WriteStream = val;
        },
        enumerable: !0,
        configurable: !0
      });
      var FileReadStream = ReadStream;
      Object.defineProperty(fs10, "FileReadStream", {
        get: function() {
          return FileReadStream;
        },
        set: function(val) {
          FileReadStream = val;
        },
        enumerable: !0,
        configurable: !0
      });
      var FileWriteStream = WriteStream;
      Object.defineProperty(fs10, "FileWriteStream", {
        get: function() {
          return FileWriteStream;
        },
        set: function(val) {
          FileWriteStream = val;
        },
        enumerable: !0,
        configurable: !0
      });
      function ReadStream(path9, options) {
        return this instanceof ReadStream ? (fs$ReadStream.apply(this, arguments), this) : ReadStream.apply(Object.create(ReadStream.prototype), arguments);
      }
      function ReadStream$open() {
        var that = this;
        open(that.path, that.flags, that.mode, function(err, fd) {
          err ? (that.autoClose && that.destroy(), that.emit("error", err)) : (that.fd = fd, that.emit("open", fd), that.read());
        });
      }
      function WriteStream(path9, options) {
        return this instanceof WriteStream ? (fs$WriteStream.apply(this, arguments), this) : WriteStream.apply(Object.create(WriteStream.prototype), arguments);
      }
      function WriteStream$open() {
        var that = this;
        open(that.path, that.flags, that.mode, function(err, fd) {
          err ? (that.destroy(), that.emit("error", err)) : (that.fd = fd, that.emit("open", fd));
        });
      }
      function createReadStream(path9, options) {
        return new fs10.ReadStream(path9, options);
      }
      function createWriteStream(path9, options) {
        return new fs10.WriteStream(path9, options);
      }
      var fs$open = fs10.open;
      fs10.open = open;
      function open(path9, flags, mode, cb) {
        return typeof mode == "function" && (cb = mode, mode = null), go$open(path9, flags, mode, cb);
        function go$open(path10, flags2, mode2, cb2, startTime) {
          return fs$open(path10, flags2, mode2, function(err, fd) {
            err && (err.code === "EMFILE" || err.code === "ENFILE") ? enqueue([go$open, [path10, flags2, mode2, cb2], err, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      return fs10;
    }
    function enqueue(elem) {
      debug("ENQUEUE", elem[0].name, elem[1]), fs9[gracefulQueue].push(elem), retry();
    }
    var retryTimer;
    function resetQueue() {
      for (var now = Date.now(), i = 0; i < fs9[gracefulQueue].length; ++i)
        fs9[gracefulQueue][i].length > 2 && (fs9[gracefulQueue][i][3] = now, fs9[gracefulQueue][i][4] = now);
      retry();
    }
    function retry() {
      if (clearTimeout(retryTimer), retryTimer = void 0, fs9[gracefulQueue].length !== 0) {
        var elem = fs9[gracefulQueue].shift(), fn = elem[0], args = elem[1], err = elem[2], startTime = elem[3], lastTime = elem[4];
        if (startTime === void 0)
          debug("RETRY", fn.name, args), fn.apply(null, args);
        else if (Date.now() - startTime >= 6e4) {
          debug("TIMEOUT", fn.name, args);
          var cb = args.pop();
          typeof cb == "function" && cb.call(null, err);
        } else {
          var sinceAttempt = Date.now() - lastTime, sinceStart = Math.max(lastTime - startTime, 1), desiredDelay = Math.min(sinceStart * 1.2, 100);
          sinceAttempt >= desiredDelay ? (debug("RETRY", fn.name, args), fn.apply(null, args.concat([startTime]))) : fs9[gracefulQueue].push(elem);
        }
        retryTimer === void 0 && (retryTimer = setTimeout(retry, 0));
      }
    }
  }
});

// node_modules/retry/lib/retry_operation.js
var require_retry_operation = __commonJS({
  "node_modules/retry/lib/retry_operation.js"(exports, module) {
    function RetryOperation(timeouts, options) {
      typeof options == "boolean" && (options = { forever: options }), this._originalTimeouts = JSON.parse(JSON.stringify(timeouts)), this._timeouts = timeouts, this._options = options || {}, this._maxRetryTime = options && options.maxRetryTime || 1 / 0, this._fn = null, this._errors = [], this._attempts = 1, this._operationTimeout = null, this._operationTimeoutCb = null, this._timeout = null, this._operationStart = null, this._options.forever && (this._cachedTimeouts = this._timeouts.slice(0));
    }
    module.exports = RetryOperation;
    RetryOperation.prototype.reset = function() {
      this._attempts = 1, this._timeouts = this._originalTimeouts;
    };
    RetryOperation.prototype.stop = function() {
      this._timeout && clearTimeout(this._timeout), this._timeouts = [], this._cachedTimeouts = null;
    };
    RetryOperation.prototype.retry = function(err) {
      if (this._timeout && clearTimeout(this._timeout), !err)
        return !1;
      var currentTime = (/* @__PURE__ */ new Date()).getTime();
      if (err && currentTime - this._operationStart >= this._maxRetryTime)
        return this._errors.unshift(new Error("RetryOperation timeout occurred")), !1;
      this._errors.push(err);
      var timeout = this._timeouts.shift();
      if (timeout === void 0)
        if (this._cachedTimeouts)
          this._errors.splice(this._errors.length - 1, this._errors.length), this._timeouts = this._cachedTimeouts.slice(0), timeout = this._timeouts.shift();
        else
          return !1;
      var self = this, timer = setTimeout(function() {
        self._attempts++, self._operationTimeoutCb && (self._timeout = setTimeout(function() {
          self._operationTimeoutCb(self._attempts);
        }, self._operationTimeout), self._options.unref && self._timeout.unref()), self._fn(self._attempts);
      }, timeout);
      return this._options.unref && timer.unref(), !0;
    };
    RetryOperation.prototype.attempt = function(fn, timeoutOps) {
      this._fn = fn, timeoutOps && (timeoutOps.timeout && (this._operationTimeout = timeoutOps.timeout), timeoutOps.cb && (this._operationTimeoutCb = timeoutOps.cb));
      var self = this;
      this._operationTimeoutCb && (this._timeout = setTimeout(function() {
        self._operationTimeoutCb();
      }, self._operationTimeout)), this._operationStart = (/* @__PURE__ */ new Date()).getTime(), this._fn(this._attempts);
    };
    RetryOperation.prototype.try = function(fn) {
      console.log("Using RetryOperation.try() is deprecated"), this.attempt(fn);
    };
    RetryOperation.prototype.start = function(fn) {
      console.log("Using RetryOperation.start() is deprecated"), this.attempt(fn);
    };
    RetryOperation.prototype.start = RetryOperation.prototype.try;
    RetryOperation.prototype.errors = function() {
      return this._errors;
    };
    RetryOperation.prototype.attempts = function() {
      return this._attempts;
    };
    RetryOperation.prototype.mainError = function() {
      if (this._errors.length === 0)
        return null;
      for (var counts = {}, mainError = null, mainErrorCount = 0, i = 0; i < this._errors.length; i++) {
        var error = this._errors[i], message = error.message, count = (counts[message] || 0) + 1;
        counts[message] = count, count >= mainErrorCount && (mainError = error, mainErrorCount = count);
      }
      return mainError;
    };
  }
});

// node_modules/retry/lib/retry.js
var require_retry = __commonJS({
  "node_modules/retry/lib/retry.js"(exports) {
    var RetryOperation = require_retry_operation();
    exports.operation = function(options) {
      var timeouts = exports.timeouts(options);
      return new RetryOperation(timeouts, {
        forever: options && options.forever,
        unref: options && options.unref,
        maxRetryTime: options && options.maxRetryTime
      });
    };
    exports.timeouts = function(options) {
      if (options instanceof Array)
        return [].concat(options);
      var opts = {
        retries: 10,
        factor: 2,
        minTimeout: 1 * 1e3,
        maxTimeout: 1 / 0,
        randomize: !1
      };
      for (var key in options)
        opts[key] = options[key];
      if (opts.minTimeout > opts.maxTimeout)
        throw new Error("minTimeout is greater than maxTimeout");
      for (var timeouts = [], i = 0; i < opts.retries; i++)
        timeouts.push(this.createTimeout(i, opts));
      return options && options.forever && !timeouts.length && timeouts.push(this.createTimeout(i, opts)), timeouts.sort(function(a, b) {
        return a - b;
      }), timeouts;
    };
    exports.createTimeout = function(attempt, opts) {
      var random = opts.randomize ? Math.random() + 1 : 1, timeout = Math.round(random * opts.minTimeout * Math.pow(opts.factor, attempt));
      return timeout = Math.min(timeout, opts.maxTimeout), timeout;
    };
    exports.wrap = function(obj, options, methods) {
      if (options instanceof Array && (methods = options, options = null), !methods) {
        methods = [];
        for (var key in obj)
          typeof obj[key] == "function" && methods.push(key);
      }
      for (var i = 0; i < methods.length; i++) {
        var method = methods[i], original = obj[method];
        obj[method] = function(original2) {
          var op = exports.operation(options), args = Array.prototype.slice.call(arguments, 1), callback = args.pop();
          args.push(function(err) {
            op.retry(err) || (err && (arguments[0] = op.mainError()), callback.apply(this, arguments));
          }), op.attempt(function() {
            original2.apply(obj, args);
          });
        }.bind(obj, original), obj[method].options = options;
      }
    };
  }
});

// node_modules/retry/index.js
var require_retry2 = __commonJS({
  "node_modules/retry/index.js"(exports, module) {
    module.exports = require_retry();
  }
});

// node_modules/signal-exit/signals.js
var require_signals = __commonJS({
  "node_modules/signal-exit/signals.js"(exports, module) {
    module.exports = [
      "SIGABRT",
      "SIGALRM",
      "SIGHUP",
      "SIGINT",
      "SIGTERM"
    ];
    process.platform !== "win32" && module.exports.push(
      "SIGVTALRM",
      "SIGXCPU",
      "SIGXFSZ",
      "SIGUSR2",
      "SIGTRAP",
      "SIGSYS",
      "SIGQUIT",
      "SIGIOT"
      // should detect profiler and enable/disable accordingly.
      // see #21
      // 'SIGPROF'
    );
    process.platform === "linux" && module.exports.push(
      "SIGIO",
      "SIGPOLL",
      "SIGPWR",
      "SIGSTKFLT",
      "SIGUNUSED"
    );
  }
});

// node_modules/signal-exit/index.js
var require_signal_exit = __commonJS({
  "node_modules/signal-exit/index.js"(exports, module) {
    var process2 = global.process, processOk = function(process3) {
      return process3 && typeof process3 == "object" && typeof process3.removeListener == "function" && typeof process3.emit == "function" && typeof process3.reallyExit == "function" && typeof process3.listeners == "function" && typeof process3.kill == "function" && typeof process3.pid == "number" && typeof process3.on == "function";
    };
    processOk(process2) ? (assert = __require("assert"), signals = require_signals(), isWin = /^win/i.test(process2.platform), EE = __require("events"), typeof EE != "function" && (EE = EE.EventEmitter), process2.__signal_exit_emitter__ ? emitter = process2.__signal_exit_emitter__ : (emitter = process2.__signal_exit_emitter__ = new EE(), emitter.count = 0, emitter.emitted = {}), emitter.infinite || (emitter.setMaxListeners(1 / 0), emitter.infinite = !0), module.exports = function(cb, opts) {
      if (!processOk(global.process))
        return function() {
        };
      assert.equal(typeof cb, "function", "a callback must be provided for exit handler"), loaded === !1 && load();
      var ev = "exit";
      opts && opts.alwaysLast && (ev = "afterexit");
      var remove = function() {
        emitter.removeListener(ev, cb), emitter.listeners("exit").length === 0 && emitter.listeners("afterexit").length === 0 && unload();
      };
      return emitter.on(ev, cb), remove;
    }, unload = function() {
      !loaded || !processOk(global.process) || (loaded = !1, signals.forEach(function(sig) {
        try {
          process2.removeListener(sig, sigListeners[sig]);
        } catch {
        }
      }), process2.emit = originalProcessEmit, process2.reallyExit = originalProcessReallyExit, emitter.count -= 1);
    }, module.exports.unload = unload, emit = function(event, code, signal) {
      emitter.emitted[event] || (emitter.emitted[event] = !0, emitter.emit(event, code, signal));
    }, sigListeners = {}, signals.forEach(function(sig) {
      sigListeners[sig] = function() {
        if (processOk(global.process)) {
          var listeners = process2.listeners(sig);
          listeners.length === emitter.count && (unload(), emit("exit", null, sig), emit("afterexit", null, sig), isWin && sig === "SIGHUP" && (sig = "SIGINT"), process2.kill(process2.pid, sig));
        }
      };
    }), module.exports.signals = function() {
      return signals;
    }, loaded = !1, load = function() {
      loaded || !processOk(global.process) || (loaded = !0, emitter.count += 1, signals = signals.filter(function(sig) {
        try {
          return process2.on(sig, sigListeners[sig]), !0;
        } catch {
          return !1;
        }
      }), process2.emit = processEmit, process2.reallyExit = processReallyExit);
    }, module.exports.load = load, originalProcessReallyExit = process2.reallyExit, processReallyExit = function(code) {
      processOk(global.process) && (process2.exitCode = code || /* istanbul ignore next */
      0, emit("exit", process2.exitCode, null), emit("afterexit", process2.exitCode, null), originalProcessReallyExit.call(process2, process2.exitCode));
    }, originalProcessEmit = process2.emit, processEmit = function(ev, arg) {
      if (ev === "exit" && processOk(global.process)) {
        arg !== void 0 && (process2.exitCode = arg);
        var ret = originalProcessEmit.apply(this, arguments);
        return emit("exit", process2.exitCode, null), emit("afterexit", process2.exitCode, null), ret;
      } else
        return originalProcessEmit.apply(this, arguments);
    }) : module.exports = function() {
      return function() {
      };
    };
    var assert, signals, isWin, EE, emitter, unload, emit, sigListeners, loaded, load, originalProcessReallyExit, processReallyExit, originalProcessEmit, processEmit;
  }
});

// node_modules/proper-lockfile/lib/mtime-precision.js
var require_mtime_precision = __commonJS({
  "node_modules/proper-lockfile/lib/mtime-precision.js"(exports, module) {
    "use strict";
    var cacheSymbol = Symbol();
    function probe(file2, fs9, callback) {
      let cachedPrecision = fs9[cacheSymbol];
      if (cachedPrecision)
        return fs9.stat(file2, (err, stat) => {
          if (err)
            return callback(err);
          callback(null, stat.mtime, cachedPrecision);
        });
      let mtime = new Date(Math.ceil(Date.now() / 1e3) * 1e3 + 5);
      fs9.utimes(file2, mtime, mtime, (err) => {
        if (err)
          return callback(err);
        fs9.stat(file2, (err2, stat) => {
          if (err2)
            return callback(err2);
          let precision = stat.mtime.getTime() % 1e3 === 0 ? "s" : "ms";
          Object.defineProperty(fs9, cacheSymbol, { value: precision }), callback(null, stat.mtime, precision);
        });
      });
    }
    function getMtime(precision) {
      let now = Date.now();
      return precision === "s" && (now = Math.ceil(now / 1e3) * 1e3), new Date(now);
    }
    module.exports.probe = probe;
    module.exports.getMtime = getMtime;
  }
});

// node_modules/proper-lockfile/lib/lockfile.js
var require_lockfile = __commonJS({
  "node_modules/proper-lockfile/lib/lockfile.js"(exports, module) {
    "use strict";
    var path9 = __require("path"), fs9 = require_graceful_fs(), retry = require_retry2(), onExit = require_signal_exit(), mtimePrecision = require_mtime_precision(), locks5 = {};
    function getLockFile(file2, options) {
      return options.lockfilePath || `${file2}.lock`;
    }
    function resolveCanonicalPath(file2, options, callback) {
      if (!options.realpath)
        return callback(null, path9.resolve(file2));
      options.fs.realpath(file2, callback);
    }
    function acquireLock(file2, options, callback) {
      let lockfilePath = getLockFile(file2, options);
      options.fs.mkdir(lockfilePath, (err) => {
        if (!err)
          return mtimePrecision.probe(lockfilePath, options.fs, (err2, mtime, mtimePrecision2) => {
            if (err2)
              return options.fs.rmdir(lockfilePath, () => {
              }), callback(err2);
            callback(null, mtime, mtimePrecision2);
          });
        if (err.code !== "EEXIST")
          return callback(err);
        if (options.stale <= 0)
          return callback(Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED", file: file2 }));
        options.fs.stat(lockfilePath, (err2, stat) => {
          if (err2)
            return err2.code === "ENOENT" ? acquireLock(file2, { ...options, stale: 0 }, callback) : callback(err2);
          if (!isLockStale(stat, options))
            return callback(Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED", file: file2 }));
          removeLock(file2, options, (err3) => {
            if (err3)
              return callback(err3);
            acquireLock(file2, { ...options, stale: 0 }, callback);
          });
        });
      });
    }
    function isLockStale(stat, options) {
      return stat.mtime.getTime() < Date.now() - options.stale;
    }
    function removeLock(file2, options, callback) {
      options.fs.rmdir(getLockFile(file2, options), (err) => {
        if (err && err.code !== "ENOENT")
          return callback(err);
        callback();
      });
    }
    function updateLock(file2, options) {
      let lock2 = locks5[file2];
      lock2.updateTimeout || (lock2.updateDelay = lock2.updateDelay || options.update, lock2.updateTimeout = setTimeout(() => {
        lock2.updateTimeout = null, options.fs.stat(lock2.lockfilePath, (err, stat) => {
          let isOverThreshold = lock2.lastUpdate + options.stale < Date.now();
          if (err)
            return err.code === "ENOENT" || isOverThreshold ? setLockAsCompromised(file2, lock2, Object.assign(err, { code: "ECOMPROMISED" })) : (lock2.updateDelay = 1e3, updateLock(file2, options));
          if (!(lock2.mtime.getTime() === stat.mtime.getTime()))
            return setLockAsCompromised(
              file2,
              lock2,
              Object.assign(
                new Error("Unable to update lock within the stale threshold"),
                { code: "ECOMPROMISED" }
              )
            );
          let mtime = mtimePrecision.getMtime(lock2.mtimePrecision);
          options.fs.utimes(lock2.lockfilePath, mtime, mtime, (err2) => {
            let isOverThreshold2 = lock2.lastUpdate + options.stale < Date.now();
            if (!lock2.released) {
              if (err2)
                return err2.code === "ENOENT" || isOverThreshold2 ? setLockAsCompromised(file2, lock2, Object.assign(err2, { code: "ECOMPROMISED" })) : (lock2.updateDelay = 1e3, updateLock(file2, options));
              lock2.mtime = mtime, lock2.lastUpdate = Date.now(), lock2.updateDelay = null, updateLock(file2, options);
            }
          });
        });
      }, lock2.updateDelay), lock2.updateTimeout.unref && lock2.updateTimeout.unref());
    }
    function setLockAsCompromised(file2, lock2, err) {
      lock2.released = !0, lock2.updateTimeout && clearTimeout(lock2.updateTimeout), locks5[file2] === lock2 && delete locks5[file2], lock2.options.onCompromised(err);
    }
    function lock(file2, options, callback) {
      options = {
        stale: 1e4,
        update: null,
        realpath: !0,
        retries: 0,
        fs: fs9,
        onCompromised: (err) => {
          throw err;
        },
        ...options
      }, options.retries = options.retries || 0, options.retries = typeof options.retries == "number" ? { retries: options.retries } : options.retries, options.stale = Math.max(options.stale || 0, 2e3), options.update = options.update == null ? options.stale / 2 : options.update || 0, options.update = Math.max(Math.min(options.update, options.stale / 2), 1e3), resolveCanonicalPath(file2, options, (err, file3) => {
        if (err)
          return callback(err);
        let operation = retry.operation(options.retries);
        operation.attempt(() => {
          acquireLock(file3, options, (err2, mtime, mtimePrecision2) => {
            if (operation.retry(err2))
              return;
            if (err2)
              return callback(operation.mainError());
            let lock2 = locks5[file3] = {
              lockfilePath: getLockFile(file3, options),
              mtime,
              mtimePrecision: mtimePrecision2,
              options,
              lastUpdate: Date.now()
            };
            updateLock(file3, options), callback(null, (releasedCallback) => {
              if (lock2.released)
                return releasedCallback && releasedCallback(Object.assign(new Error("Lock is already released"), { code: "ERELEASED" }));
              unlock(file3, { ...options, realpath: !1 }, releasedCallback);
            });
          });
        });
      });
    }
    function unlock(file2, options, callback) {
      options = {
        fs: fs9,
        realpath: !0,
        ...options
      }, resolveCanonicalPath(file2, options, (err, file3) => {
        if (err)
          return callback(err);
        let lock2 = locks5[file3];
        if (!lock2)
          return callback(Object.assign(new Error("Lock is not acquired/owned by you"), { code: "ENOTACQUIRED" }));
        lock2.updateTimeout && clearTimeout(lock2.updateTimeout), lock2.released = !0, delete locks5[file3], removeLock(file3, options, callback);
      });
    }
    function check(file2, options, callback) {
      options = {
        stale: 1e4,
        realpath: !0,
        fs: fs9,
        ...options
      }, options.stale = Math.max(options.stale || 0, 2e3), resolveCanonicalPath(file2, options, (err, file3) => {
        if (err)
          return callback(err);
        options.fs.stat(getLockFile(file3, options), (err2, stat) => err2 ? err2.code === "ENOENT" ? callback(null, !1) : callback(err2) : callback(null, !isLockStale(stat, options)));
      });
    }
    function getLocks() {
      return locks5;
    }
    onExit(() => {
      for (let file2 in locks5) {
        let options = locks5[file2].options;
        try {
          options.fs.rmdirSync(getLockFile(file2, options));
        } catch {
        }
      }
    });
    module.exports.lock = lock;
    module.exports.unlock = unlock;
    module.exports.check = check;
    module.exports.getLocks = getLocks;
  }
});

// node_modules/proper-lockfile/lib/adapter.js
var require_adapter = __commonJS({
  "node_modules/proper-lockfile/lib/adapter.js"(exports, module) {
    "use strict";
    var fs9 = require_graceful_fs();
    function createSyncFs(fs10) {
      let methods = ["mkdir", "realpath", "stat", "rmdir", "utimes"], newFs = { ...fs10 };
      return methods.forEach((method) => {
        newFs[method] = (...args) => {
          let callback = args.pop(), ret;
          try {
            ret = fs10[`${method}Sync`](...args);
          } catch (err) {
            return callback(err);
          }
          callback(null, ret);
        };
      }), newFs;
    }
    function toPromise(method) {
      return (...args) => new Promise((resolve, reject) => {
        args.push((err, result) => {
          err ? reject(err) : resolve(result);
        }), method(...args);
      });
    }
    function toSync(method) {
      return (...args) => {
        let err, result;
        if (args.push((_err, _result) => {
          err = _err, result = _result;
        }), method(...args), err)
          throw err;
        return result;
      };
    }
    function toSyncOptions(options) {
      if (options = { ...options }, options.fs = createSyncFs(options.fs || fs9), typeof options.retries == "number" && options.retries > 0 || options.retries && typeof options.retries.retries == "number" && options.retries.retries > 0)
        throw Object.assign(new Error("Cannot use retries with the sync api"), { code: "ESYNC" });
      return options;
    }
    module.exports = {
      toPromise,
      toSync,
      toSyncOptions
    };
  }
});

// node_modules/proper-lockfile/index.js
var require_proper_lockfile = __commonJS({
  "node_modules/proper-lockfile/index.js"(exports, module) {
    "use strict";
    var lockfile = require_lockfile(), { toPromise, toSync, toSyncOptions } = require_adapter();
    async function lock(file2, options) {
      let release = await toPromise(lockfile.lock)(file2, options);
      return toPromise(release);
    }
    function lockSync(file2, options) {
      let release = toSync(lockfile.lock)(file2, toSyncOptions(options));
      return toSync(release);
    }
    function unlock(file2, options) {
      return toPromise(lockfile.unlock)(file2, options);
    }
    function unlockSync(file2, options) {
      return toSync(lockfile.unlock)(file2, toSyncOptions(options));
    }
    function check(file2, options) {
      return toPromise(lockfile.check)(file2, options);
    }
    function checkSync(file2, options) {
      return toSync(lockfile.check)(file2, toSyncOptions(options));
    }
    module.exports = lock;
    module.exports.lock = lock;
    module.exports.unlock = unlock;
    module.exports.lockSync = lockSync;
    module.exports.unlockSync = unlockSync;
    module.exports.check = check;
    module.exports.checkSync = checkSync;
  }
});

// src/store/store.ts
var import_proper_lockfile = __toESM(require_proper_lockfile(), 1);
import fs3 from "node:fs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import path3 from "node:path";

// src/shared/logger.ts
var PluginLogger = class {
  entries = [];
  debugEnabled = !1;
  stderrOutput = !0;
  setDebug(enabled) {
    this.debugEnabled = enabled;
  }
  setStderrOutput(enabled) {
    this.stderrOutput = enabled;
  }
  push(level, scope, message, data) {
    if (level === "debug" && !this.debugEnabled)
      return;
    let entry = {
      ts: (/* @__PURE__ */ new Date()).toISOString(),
      level,
      scope,
      message,
      ...data !== void 0 ? { data } : {}
    };
    if (this.entries.push(entry), this.entries.length > 300 && this.entries.splice(0, this.entries.length - 300), this.stderrOutput) {
      let suffix = data !== void 0 ? ` ${safeStringify(data)}` : "";
      process.stderr.write(`[${entry.ts}] [${level.toUpperCase()}] [${scope}] ${message}${suffix}
`);
    }
  }
  debug(scope, message, data) {
    this.push("debug", scope, message, data);
  }
  info(scope, message, data) {
    this.push("info", scope, message, data);
  }
  warn(scope, message, data) {
    this.push("warn", scope, message, data);
  }
  error(scope, message, data) {
    this.push("error", scope, message, data);
  }
  getEntries(limit = 100) {
    return limit <= 0 ? [] : this.entries.slice(-limit);
  }
  clear() {
    this.entries = [];
  }
};
function safeStringify(value) {
  try {
    return value instanceof Error ? JSON.stringify({ name: value.name, message: value.message }) : JSON.stringify(value);
  } catch {
    return String(value);
  }
}
var logger = new PluginLogger();

// src/config/paths.ts
import fs2 from "node:fs";

// src/scoped/service/common.ts
import { promises as fs } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
var KEY = /^[a-f0-9]{32}$/, fresh = () => randomBytes(16).toString("hex");
function dataHome() {
  return path.resolve(
    process.env.AGY_COMFY_HOME || path.join(
      process.platform === "win32" ? process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local") : process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"),
      "agy-comfyui"
    )
  );
}
function fail(msg) {
  throw new Error(msg);
}
function keyOf(v) {
  return typeof v == "string" && KEY.test(v) ? v : fail("\u9700\u8981\u6709\u6548\u7684 32 \u4F4D\u5DE5\u4F5C\u5BA4\u4F1A\u8BDD\u952E\uFF1B\u8BF7\u6253\u5F00\u6216\u6062\u590D\u81EA\u5DF1\u7684\u5DE5\u4F5C\u5BA4\u3002");
}
async function atomic(file2, v) {
  await fs.mkdir(path.dirname(file2), { recursive: !0, mode: 448 });
  let tmp = file2 + "." + fresh() + ".tmp";
  try {
    await fs.writeFile(tmp, JSON.stringify(v), { flag: "wx", mode: 384 }), await fs.rename(tmp, file2);
  } finally {
    await fs.rm(tmp, { force: !0 }).catch(() => {
    });
  }
}
async function json(file2, fallback) {
  try {
    return JSON.parse(await fs.readFile(file2, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT" && fallback !== void 0) return fallback;
    throw e;
  }
}

// src/config/paths.ts
import os from "node:os";
import path2 from "node:path";
var POINTER_DIR = path2.join(os.homedir(), ".gemini", "agy-comfyui"), POINTER_FILE = path2.join(POINTER_DIR, "runtime-dir.json");
function resolveDataDir(preferredDir) {
  let candidates = [
    preferredDir,
    process.env.AGY_COMFYUI_DATA_DIR,
    process.env.AGY_COMFYUI_PLUGIN_DATA,
    process.env.PLUGIN_DATA
  ];
  for (let candidate of candidates) {
    let cleaned = candidate?.trim();
    if (cleaned && !cleaned.includes("${PLUGIN_DATA}"))
      return path2.resolve(cleaned);
  }
  try {
    if (fs2.existsSync(POINTER_FILE)) {
      let parsed = JSON.parse(fs2.readFileSync(POINTER_FILE, "utf8"));
      if (parsed.dataDir && typeof parsed.dataDir == "string")
        return path2.resolve(parsed.dataDir);
    }
  } catch {
  }
  return path2.join(os.homedir(), ".gemini", "agy-comfyui", "data");
}
function recordRuntimePointer(dataDir) {
  if (!(process.env.AGY_COMFYUI_NO_POINTER === "1" || process.env.AGY_COMFYUI_PREFLIGHT === "1"))
    try {
      fs2.mkdirSync(POINTER_DIR, { recursive: !0 }), atomicWriteJson(POINTER_FILE, {
        dataDir: path2.resolve(dataDir),
        updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
        pid: process.pid
      });
    } catch {
    }
}
function getRuntimePaths(dataDir = resolveDataDir()) {
  let root = canonicalCandidate(dataDir), privateRoot = canonicalCandidate(dataHome());
  if (isWithinDir(root, privateRoot) || isWithinDir(privateRoot, root))
    throw new Error(
      "SecurityError: The shared data directory and private Studio directory overlap. Configure separate AGY_COMFYUI_DATA_DIR and AGY_COMFY_HOME paths; neither directory was modified."
    );
  return {
    dataDir: root,
    storeFile: path2.join(root, "store.json"),
    workflowsDir: path2.join(root, "workflows"),
    skillsDir: path2.join(root, "skills"),
    outputsDir: path2.join(root, "outputs"),
    previewsDir: path2.join(root, "previews"),
    tmpDir: path2.join(root, "tmp"),
    sidecarStateFile: path2.join(root, "sidecar-state.json")
  };
}
function ensureRuntimeDirs(paths) {
  for (let dir of [
    paths.dataDir,
    paths.workflowsDir,
    paths.skillsDir,
    paths.outputsDir,
    paths.previewsDir,
    paths.tmpDir
  ])
    fs2.mkdirSync(dir, { recursive: !0 });
}
function atomicWriteFile(targetPath, data) {
  let dir = path2.dirname(targetPath);
  fs2.mkdirSync(dir, { recursive: !0 });
  let tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs2.writeFileSync(tmpPath, data, { flag: "wx", mode: 384 }), fs2.renameSync(tmpPath, targetPath);
  } finally {
    try {
      fs2.unlinkSync(tmpPath);
    } catch {
    }
  }
}
function atomicWriteJson(targetPath, value) {
  atomicWriteFile(targetPath, JSON.stringify(value, null, 2));
}
function isWithinDir(baseDir, candidatePath) {
  let resolvedBase = path2.resolve(baseDir), resolvedCandidate = path2.resolve(candidatePath), rel = path2.relative(resolvedBase, resolvedCandidate);
  return rel === "" || !rel.startsWith("..") && !path2.isAbsolute(rel);
}
function canonicalCandidate(candidate) {
  let full = path2.resolve(candidate), pending = [], probe = full;
  for (; ; )
    try {
      return fs2.lstatSync(probe), path2.resolve(fs2.realpathSync(probe), ...pending.reverse());
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      try {
        if (fs2.lstatSync(probe).isSymbolicLink())
          throw new Error("SecurityError: Dangling symlink.");
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
      let next = path2.dirname(probe);
      if (next === probe)
        throw new Error("SecurityError: Cannot canonicalize path.");
      pending.push(path2.basename(probe)), probe = next;
    }
}
function assertPathAuthorized(candidatePath, allowedDirs) {
  let canonical = canonicalCandidate(candidatePath);
  if ([
    dataHome(),
    POINTER_FILE,
    process.env.AGY_COMFY_HOST_CONFIG || path2.join(os.homedir(), ".gemini", "config", "config.json")
  ].some((f) => isWithinDir(canonicalCandidate(f), canonical)))
    throw new Error(
      "SecurityError: Not a shared media path (private Studio data or host configuration)."
    );
  if (allowedDirs.some(
    (dir) => dir && isWithinDir(canonicalCandidate(dir), canonical)
  ))
    return canonical;
  throw new Error(
    `SecurityError: Access denied for path "${candidatePath}". It is outside authorized directories.`
  );
}
function sanitizeSlug(input, fallback = "workflow") {
  return input.trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 64) || fallback;
}

// src/store/store.ts
function createDefaultSettings(paths) {
  return {
    comfyUrl: process.env.COMFYUI_URL || "http://127.0.0.1:8188",
    autoDetect: !0,
    allowRemote: !1,
    extraAllowedDirs: [],
    outputArchiveDir: paths.outputsDir,
    defaultTimeoutSec: 300,
    language: "zh-CN",
    notifyMode: "none",
    autoWakeOriginalConversation: !1,
    debugLogging: !1,
    wsReconnectMaxDelayMs: 15e3
  };
}
var PluginStore = class {
  paths;
  state;
  stamp = "";
  locked = !1;
  // store.json stays a v1 document. A short exclusive lock around reload/mutate/rename
  // keeps MCP, hooks and sidecar from replacing each other's snapshots.
  change(fn) {
    if (this.locked) return fn();
    let until = performance.now() + 12e3, release;
    for (; ; )
      try {
        release = import_proper_lockfile.default.lockSync(this.paths.storeFile, {
          realpath: !1,
          stale: 1e4
        });
        break;
      } catch (e) {
        if (e.code !== "ELOCKED" || performance.now() >= until)
          throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    this.locked = !0;
    try {
      return this.reload(), fn();
    } finally {
      this.locked = !1, release();
    }
  }
  fileStamp() {
    let st = fs3.statSync(this.paths.storeFile, { bigint: !0 });
    return [st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
  }
  constructor(dataDir = resolveDataDir()) {
    this.paths = getRuntimePaths(dataDir), ensureRuntimeDirs(this.paths), recordRuntimePointer(this.paths.dataDir), this.state = {
      version: 1,
      settings: createDefaultSettings(this.paths),
      workflows: {},
      jobs: {},
      assets: {},
      pendingWakeups: []
    }, this.change(() => {
      fs3.existsSync(this.paths.storeFile) || this.save();
    });
  }
  load() {
    this.reload();
  }
  reload() {
    if (fs3.existsSync(this.paths.storeFile))
      try {
        let stamp = this.fileStamp(), raw = JSON.parse(
          fs3.readFileSync(this.paths.storeFile, "utf8")
        );
        if (!raw || raw.version !== 1 || !raw.settings || !raw.jobs || !raw.workflows || !raw.assets)
          throw new Error(
            "Unsupported or incomplete store.json (preserved without rewriting)."
          );
        let defaults = createDefaultSettings(this.paths);
        this.state = {
          ...raw,
          version: 1,
          settings: {
            ...defaults,
            ...raw.settings || {},
            outputArchiveDir: raw.settings?.outputArchiveDir || defaults.outputArchiveDir
          },
          workflows: raw.workflows || {},
          jobs: raw.jobs || {},
          assets: raw.assets || {},
          pendingWakeups: Array.isArray(raw.pendingWakeups) ? raw.pendingWakeups : []
        };
        for (let j of Object.values(this.state.jobs))
          j.comfyUrl ??= this.state.settings.comfyUrl.replace(/\/+$/, ""), j.status === "queued" && j.pendingPromptAck === void 0 && j.progress?.label === "\u63D0\u4EA4\u56DE\u6267\u4E0D\u786E\u5B9A\uFF0C\u8BF7\u6309\u672C\u4EFB\u52A1 ID \u6062\u590D\uFF0C\u52FF\u91CD\u590D\u63D0\u4EA4" && (j.pendingPromptAck = !0, j.status = "unresolved");
        this.stamp = stamp, logger.setDebug(this.state.settings.debugLogging);
      } catch (err) {
        throw new Error(
          `Cannot read shared store; original was not modified: ${err?.message || err}`
        );
      }
  }
  syncIfModifiedExternally() {
    try {
      if (!fs3.existsSync(this.paths.storeFile)) return !1;
      if (this.fileStamp() !== this.stamp)
        return this.load(), !0;
    } catch {
    }
    return !1;
  }
  save() {
    if (!this.locked)
      throw new Error("Shared store write without a transaction");
    ensureRuntimeDirs(this.paths), atomicWriteJson(this.paths.storeFile, this.state);
    try {
      this.stamp = this.fileStamp();
    } catch {
    }
  }
  getSettings() {
    return { ...this.state.settings };
  }
  getNotificationEpoch() {
    return this.state.notificationEpoch || "pre-0.2.1";
  }
  updateSettings(patch) {
    return this.change(() => {
      let next = {
        ...this.state.settings,
        ...patch,
        extraAllowedDirs: Array.isArray(patch.extraAllowedDirs) ? patch.extraAllowedDirs : this.state.settings.extraAllowedDirs
      };
      return next.notifyMode !== this.state.settings.notifyMode && (this.state.notificationEpoch = randomUUID()), this.state.settings = next, logger.setDebug(next.debugLogging), this.save(), { ...next };
    });
  }
  getAuthorizedDirs() {
    let dirs = [
      this.paths.dataDir,
      this.paths.outputsDir,
      this.paths.workflowsDir,
      this.paths.skillsDir,
      this.paths.tmpDir,
      process.cwd(),
      ...this.state.settings.extraAllowedDirs
    ];
    return Array.from(
      new Set(dirs.filter(Boolean).map((d) => path3.resolve(d)))
    );
  }
  // --- Workflows ---
  listWorkflows() {
    return Object.values(this.state.workflows).sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt)
    );
  }
  getWorkflow(idOrName) {
    if (Object.hasOwn(this.state.workflows, idOrName))
      return this.state.workflows[idOrName];
    let lower = idOrName.trim().toLowerCase();
    return Object.values(this.state.workflows).find(
      (w) => w.id.toLowerCase() === lower || w.name.toLowerCase() === lower
    );
  }
  resolveUniqueWorkflowId(desiredName) {
    let base = sanitizeSlug(desiredName, "workflow");
    if (!this.state.workflows[base] && !fs3.existsSync(path3.join(this.paths.workflowsDir, `${base}.json`)))
      return base;
    let idx = 2;
    for (; this.state.workflows[`${base}-${idx}`] || fs3.existsSync(path3.join(this.paths.workflowsDir, `${base}-${idx}.json`)); )
      idx += 1;
    return `${base}-${idx}`;
  }
  upsertWorkflow(record2, options = {}) {
    return this.change(() => {
      if (!/^[\p{L}\p{N}_-]{1,80}$/u.test(record2.id) || ["__proto__", "constructor", "prototype"].includes(record2.id))
        throw new Error("Invalid workflow identifier");
      let id = Object.hasOwn(this.state.workflows, record2.id) && !options.overwrite ? this.resolveUniqueWorkflowId(record2.id) : record2.id, saved = { ...record2, id };
      return this.state.workflows[id] = saved, atomicWriteJson(
        path3.join(this.paths.workflowsDir, `${id}.json`),
        saved.rawWorkflow
      ), this.save(), saved;
    });
  }
  deleteWorkflow(id) {
    return this.change(() => {
      if (!Object.hasOwn(this.state.workflows, id) || !/^[\p{L}\p{N}_-]{1,80}$/u.test(id))
        return !1;
      delete this.state.workflows[id];
      let wfFile = path3.join(this.paths.workflowsDir, `${id}.json`);
      return fs3.existsSync(wfFile) && fs3.rmSync(wfFile, { force: !0 }), this.save(), !0;
    });
  }
  // --- Jobs ---
  listJobs(filter) {
    let jobs = Object.values(this.state.jobs);
    return filter?.status && (jobs = jobs.filter((j) => j.status === filter.status)), filter?.conversationId && (jobs = jobs.filter((j) => j.conversationId === filter.conversationId)), jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), filter?.limit && filter.limit > 0 && (jobs = jobs.slice(0, filter.limit)), jobs;
  }
  getJob(jobId) {
    return Object.hasOwn(this.state.jobs, jobId) ? this.state.jobs[jobId] : void 0;
  }
  getJobByPromptId(promptId, endpoint) {
    return Object.values(this.state.jobs).find(
      (j) => j.promptId === promptId && (!endpoint || j.comfyUrl === endpoint)
    );
  }
  /** Adopt the prompt ID acknowledged by this request or proven by the original queue/history
   * marker + client id. Never steal another run's identity, including across two live writers. */
  acknowledgePrompt(job, pid, issues) {
    if (/^[A-Za-z0-9_-]{1,128}$/.test(pid))
      return this.change(() => {
        let current = this.state.jobs[job.id];
        if (!(!current || current.clientId !== job.clientId || current.comfyUrl !== job.comfyUrl || !current.pendingPromptAck && current.promptId !== pid || Object.values(this.state.jobs).some(
          (j) => j.id !== current.id && j.comfyUrl === current.comfyUrl && j.promptId === pid
        )))
          return !current.pendingPromptAck && current.promptId === pid ? (issues?.length && !current.submissionIssues?.length && (current.submissionIssues = issues, current.revision = (current.revision ?? 0) + 1, this.save()), current) : (current.promptId = pid, current.submissionStatus = "accepted", issues?.length && (current.submissionIssues = issues), delete current.pendingPromptAck, delete current.pendingAckSearchStoppedAt, current.status === "unresolved" && !current.historySignalAt && (current.status = "queued", current.progress = {
            ...current.progress,
            label: "\u5DF2\u627E\u56DE\u63D0\u4EA4\uFF0C\u6B63\u5728\u786E\u8BA4\u6267\u884C\u72B6\u6001\u2026"
          }), current.revision = (current.revision ?? 0) + 1, this.save(), current);
      });
  }
  adoptExternalJob(job) {
    return this.change(() => {
      let existing = Object.values(this.state.jobs).find(
        (row) => row.promptId === job.promptId && (!row.comfyUrl || row.comfyUrl === job.comfyUrl)
      );
      if (existing) {
        if (!job.studioScope || existing.studioScope !== job.studioScope) throw Error("\u6B64 prompt_id \u5DF2\u5173\u8054\u5230\u5176\u4ED6\u4E0A\u4E0B\u6587\u3002");
        return existing;
      }
      return this.state.jobs[job.id] = { ...job, revision: 1 }, this.save(), this.state.jobs[job.id];
    });
  }
  saveJob(job, observed) {
    return this.change(() => {
      let current = this.state.jobs[job.id];
      return observed && (!current || (current.revision ?? 0) !== observed.revision || current.promptId !== observed.promptId || current.comfyUrl !== observed.comfyUrl) ? !1 : current && ["canceled", "failed", "completed"].includes(current.status) ? (job.notifiedAgent && !current.notifiedAgent && (current.notifiedAgent = !0, this.save()), !1) : (current && !current.pendingPromptAck && job.pendingPromptAck && (delete job.pendingPromptAck, job.promptId = current.promptId), job.revision = (current?.revision ?? 0) + 1, current?.notifiedAgent && (job.notifiedAgent = !0), this.state.jobs[job.id] = job, this.save(), !0);
    });
  }
  /**
   * Prune old terminal jobs to keep store bounded while retaining recent history & all active jobs.
   */
  pruneOldJobs(keepTerminal = 120) {
    return this.change(() => {
      let terminal = Object.values(this.state.jobs).filter(
        (j) => j.status === "completed" || j.status === "failed" || j.status === "canceled"
      ).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (!(terminal.length <= keepTerminal)) {
        for (let old of terminal.slice(keepTerminal))
          (old.receiptKeepUntil ?? 0) <= Date.now() && delete this.state.jobs[old.id];
        this.save();
      }
    });
  }
  /** Pin only the originating job during the receipt lifetime; concurrent pruning cannot
   * replace it with another run sharing a stale job identifier. */
  retainForReceipt(job, until) {
    return this.change(() => {
      let cur = this.state.jobs[job.id];
      return !cur || cur.createdAt !== job.createdAt || cur.promptId !== job.promptId || cur.studioScope !== job.studioScope || cur.conversationId !== job.conversationId ? !1 : (cur.receiptKeepUntil = Math.max(cur.receiptKeepUntil ?? 0, until), this.save(), !0);
    });
  }
  /** Forget the archive index and job projection only; neither managed nor Comfy output bytes are deleted. */
  forgetJobAsset(job, id) {
    return this.change(() => {
      let cur = this.state.jobs[job.id], asset = this.state.assets[id];
      return !cur || cur.studioScope !== job.studioScope || cur.conversationId !== job.conversationId || cur.promptId !== job.promptId || asset?.jobId !== cur.id || asset?.promptId !== cur.promptId || !cur.outputs.some((o) => o.id === id) ? !1 : (cur.outputs = cur.outputs.filter((o) => o.id !== id), delete this.state.assets[id], this.save(), !0);
    });
  }
  // --- Assets ---
  listAssets(filter) {
    let list = Object.values(this.state.assets);
    if (filter?.kind && (list = list.filter((a) => a.kind === filter.kind)), filter?.workflowId && (list = list.filter((a) => a.workflowId === filter.workflowId)), filter?.search) {
      let q = filter.search.trim().toLowerCase();
      list = list.filter(
        (a) => a.filename.toLowerCase().includes(q) || a.workflowName.toLowerCase().includes(q) || (a.modelSummary || "").toLowerCase().includes(q) || JSON.stringify(a.paramsSummary || {}).toLowerCase().includes(q)
      );
    }
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), filter?.limit && filter.limit > 0 && (list = list.slice(0, filter.limit)), list;
  }
  getAsset(assetId) {
    return Object.hasOwn(this.state.assets, assetId) ? this.state.assets[assetId] : void 0;
  }
  saveAsset(asset) {
    return this.change(() => {
      this.state.assets[asset.id] = asset, this.save();
    });
  }
  deleteAsset(assetId, options) {
    return this.change(() => {
      if (!options.confirm)
        throw new Error("Deletion refused: explicit confirm=true is required.");
      let existing = this.state.assets[assetId];
      if (!existing) return !1;
      if (options.deleteLocalFile && existing.localPath && isWithinDir(this.paths.outputsDir, existing.localPath) && fs3.existsSync(existing.localPath)) {
        let allowed = assertPathAuthorized(existing.localPath, [
          this.paths.outputsDir
        ]);
        fs3.rmSync(allowed, { force: !0 });
      }
      return delete this.state.assets[assetId], this.save(), !0;
    });
  }
  /** One atomic durable terminal transition including output index + wakeup, shared by all readers. */
  finishJob(job, assets = []) {
    return this.change(() => {
      let prev = this.state.jobs[job.id];
      if (!prev || ["completed", "failed", "canceled"].includes(prev.status))
        return prev || job;
      job.revision = (prev.revision ?? 0) + 1, job.notifiedAgent ||= prev.notifiedAgent, this.state.jobs[job.id] = job;
      for (let asset of assets) this.state.assets[asset.id] = asset;
      return (job.status !== "canceled" || job.noticePlan) && !job.notifiedAgent && !this.state.pendingWakeups.some((w) => w.jobId === job.id) && this.state.pendingWakeups.push({
        jobId: job.id,
        promptId: job.promptId,
        conversationId: job.conversationId,
        workflowName: job.workflowName,
        status: job.status,
        createdAt: job.completedAt || (/* @__PURE__ */ new Date()).toISOString()
      }), this.save(), job;
    });
  }
  /** At-most-once attempt, not proof of delivery. Persist before external notification. */
  claimAgentNotice(jobId, expectedPlan) {
    return this.change(() => {
      let job = this.state.jobs[jobId];
      return !job || job.notifiedAgent || !["completed", "failed", "canceled"].includes(job.status) || expectedPlan && (this.state.settings.notifyMode !== expectedPlan.mode || this.getNotificationEpoch() !== expectedPlan.epoch || job.noticePlan?.bindingTag !== expectedPlan.bindingTag || job.noticePlan.epoch !== expectedPlan.epoch) ? !1 : (job.notifiedAgent = !0, job.notificationDelivery = {
        status: "attempted",
        at: (/* @__PURE__ */ new Date()).toISOString()
      }, this.save(), !0);
    });
  }
  recordAgentDelivery(jobId, outcome) {
    this.change(() => {
      let job = this.state.jobs[jobId];
      job?.notificationDelivery?.status === "attempted" && (job.notificationDelivery = outcome, this.save());
    });
  }
  // --- Pending agent wakeups ---
  listPendingWakeups() {
    return [...this.state.pendingWakeups];
  }
  enqueueWakeup(entry) {
    return this.change(() => {
      this.state.jobs[entry.jobId]?.notifiedAgent || this.state.pendingWakeups.some(
        (w) => w.jobId === entry.jobId
      ) || (this.state.pendingWakeups.push(entry), this.save());
    });
  }
  consumeWakeup(jobId) {
    return this.change(() => {
      let next = this.state.pendingWakeups.filter((w) => w.jobId !== jobId);
      next.length !== this.state.pendingWakeups.length && (this.state.pendingWakeups = next, this.save());
    });
  }
};

// src/merged/directory-policy.ts
import fs4 from "node:fs";
import os2 from "node:os";
import path4 from "node:path";
var directoryFields = { output: "comfyOutputDir", models: "comfyModelsDir", workflows: "comfyWorkflowsDir" }, overlap = (a, b) => isWithinDir(a, b) || isWithinDir(b, a), same = (a, b) => path4.relative(a, b) === "", local = (p) => !!p && path4.isAbsolute(p) && !/^(?:\\\\|\/\/)/.test(p) && !p.split(/[\\/]/).includes("..");
function grantRoot(value, store) {
  if (!local(value)) throw Error("\u9700\u8981\u672C\u673A\u7EDD\u5BF9\u76EE\u5F55\uFF0C\u4E0D\u63A5\u53D7\u7F51\u7EDC\u5171\u4EAB\u6216\u8DEF\u5F84\u8DF3\u8F6C\u3002");
  let abs = path4.resolve(value);
  if (same(abs, path4.parse(abs).root) || isWithinDir(abs, os2.homedir()) || [dataHome(), store.paths.dataDir, path4.join(os2.homedir(), ".gemini"), ...process.env.AGY_COMFY_HOST_CONFIG ? [process.env.AGY_COMFY_HOST_CONFIG] : []].some((p) => overlap(abs, path4.resolve(p))))
    throw Error("\u4E0D\u80FD\u5C06\u4E3B\u76EE\u5F55\u3001\u63D2\u4EF6\u79C1\u6709\u6570\u636E\u3001\u5BBF\u4E3B\u914D\u7F6E\u6216\u5176\u4E0A\u7EA7\u76EE\u5F55\u7528\u4E8E\u6B64\u6388\u6743\u3002");
  let real = fs4.realpathSync(abs);
  if (!same(real, abs) || !fs4.lstatSync(real).isDirectory()) throw Error("\u76EE\u5F55\u5DF2\u6539\u6307\u6216\u4E0D\u662F\u672C\u673A\u666E\u901A\u76EE\u5F55\u3002");
  return real;
}
function configureDirectories(store, entries) {
  let settings = store.getSettings(), next = {};
  for (let [k, v] of Object.entries(entries)) {
    let key = directoryFields[k];
    next[key] = v === null ? void 0 : grantRoot(v, store);
  }
  let merged = { ...settings, ...next };
  for (let [i, a] of Object.values(directoryFields).entries()) for (let b of Object.values(directoryFields).slice(i + 1))
    if (merged[a] && merged[b] && overlap(merged[a], merged[b])) throw Error("\u4E0D\u540C\u7528\u9014\u7684\u6388\u6743\u76EE\u5F55\u4E0D\u80FD\u91CD\u53E0\u3002");
  store.updateSettings(next);
}

// src/merged/node-policy.ts
var import_proper_lockfile2 = __toESM(require_proper_lockfile(), 1);
import { promises as fs5 } from "node:fs";
import path5 from "node:path";

// src/workflows/seed.ts
var MAX_SEED = (1n << 64n) - 1n;

// src/scoped/library/graph.ts
var MAX_GRAPH_BYTES = 1024 * 1024;
var record = (v) => v !== null && typeof v == "object" && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)), LOCAL_NODE_CLASSES = new Set(`
CheckpointLoaderSimple VAELoader UNETLoader CLIPLoader DualCLIPLoader TripleCLIPLoader CLIPVisionLoader CLIPVisionEncode
LoraLoader LoraLoaderModelOnly UpscaleModelLoader ImageUpscaleWithModel CLIPSetLastLayer
CLIPTextEncode CLIPTextEncodeSDXL CLIPTextEncodeSDXLRefiner CLIPTextEncodeFlux FluxGuidance
ConditioningCombine ConditioningConcat ConditioningAverage ConditioningZeroOut ConditioningSetArea ConditioningSetAreaPercentage ConditioningSetMask ConditioningSetTimestepRange
KSampler KSamplerAdvanced EmptyLatentImage EmptySD3LatentImage EmptyHunyuanLatentVideo EmptyHunyuanLatentVideo15 EmptyLTXVLatentVideo
ModelSamplingDiscrete ModelSamplingSD3 ModelSamplingFlux ModelSamplingAuraFlow
VAEEncode VAEEncodeTiled VAEEncodeForInpaint VAEDecode VAEDecodeTiled InpaintModelConditioning
ImageScale ImageScaleBy ImageCrop ImageBatch ImageFromBatch ImagePadForOutpaint ImageCompositeMasked EmptyImage
SolidMask FeatherMask InvertMask GrowMask MaskComposite MaskToImage ImageToMask LatentCompositeMasked SetLatentNoiseMask
LatentUpscale LatentUpscaleBy RepeatLatentBatch LatentFromBatch LatentComposite LatentCrop
LoadImage LoadImageMask PreviewImage SaveImage ControlNetLoader ControlNetApply ControlNetApplyAdvanced
RandomNoise DisableNoise KSamplerSelect BasicScheduler BasicGuider CFGGuider DualCFGGuider SamplerCustom SamplerCustomAdvanced
SplitSigmas SplitSigmasDenoise FlipSigmas KarrasScheduler ExponentialScheduler BetaSamplingScheduler SDTurboScheduler
WanImageToVideo WanFirstLastFrameToVideo WanVaceToVideo Wan22ImageToVideoLatent WanCameraImageToVideo
LoadVideo CreateVideo SaveVideo SaveWEBM GetVideoComponents LoadAudio PreviewAudio SaveAudio SaveAudioAdvanced SaveAudioMP3 SaveAudioOpus EmptyAudio
VAEDecodeAudio VAEEncodeAudio EmptyLatentAudio ConditioningStableAudioSeconds
`.trim().split(/\s+/));
var specs = {
  seed: [0, Number.MAX_SAFE_INTEGER, 1],
  noise_seed: [0, Number.MAX_SAFE_INTEGER, 1],
  width: [1, 8192, 1],
  height: [1, 8192, 1],
  steps: [1, 1e3, 1],
  batch_size: [1, 64, 1],
  cfg: [0, 1e3, 0],
  denoise: [0, 1, 0],
  guidance: [0, 1e3, 0],
  fps: [1e-3, 240, 0],
  length: [1, 4096, 1],
  start_at_step: [0, 1e4, 1],
  end_at_step: [0, 1e4, 1],
  strength_model: [-100, 100, 0],
  strength_clip: [-100, 100, 0],
  crf: [0, 63, 0],
  duration: [0.01, 600, 0],
  sample_rate: [1e3, 192e3, 1],
  channels: [1, 2, 1]
};

// src/comfyui/discovery.ts
var LOOPBACK_HOSTS = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
function normalizeBaseUrl(rawUrl) {
  let trimmed = rawUrl.trim(), withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`, parsed = new URL(withProto);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "")}`;
}
function isLoopbackUrl(rawUrl) {
  try {
    let parsed = new URL(normalizeBaseUrl(rawUrl));
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return !1;
  }
}
function assertAllowedComfyUrl(rawUrl, allowRemote = !1) {
  let normalized = normalizeBaseUrl(rawUrl), parsed = new URL(normalized);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error(
      `Unsupported protocol "${parsed.protocol}" for ComfyUI URL. Only http/https allowed.`
    );
  if (!allowRemote && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()))
    throw new Error(
      `SecurityError: Refusing non-loopback ComfyUI URL "${normalized}" while allowRemote is false.`
    );
  return normalized;
}

// src/merged/node-policy.ts
var policyFile = () => path5.join(dataHome(), "operator", "native-local-nodes-v1.json"), validName = (v) => typeof v == "string" && v.trim() === v && /^[\p{L}\p{N}_][\p{L}\p{N}_ .:()/-]{0,159}$/u.test(v) && !["__proto__", "constructor", "prototype"].includes(v);
async function readGrants() {
  let f = policyFile();
  try {
    let st = await fs5.lstat(f);
    if (!st.isFile() || st.size > 256 * 1024 || path5.relative(path5.resolve(f), await fs5.realpath(f)) !== "")
      throw Error("\u672C\u673A\u8282\u70B9\u6388\u6743\u6587\u4EF6\u4E0D\u53EF\u8BFB\u53D6\u3002");
    let p = JSON.parse(await fs5.readFile(f, "utf8"));
    if (p?.version !== 1 || !record(p.endpoints) || Object.entries(p.endpoints).some(
      ([e, n]) => !isLoopbackUrl(e) || !Array.isArray(n) || n.length > 1024 || n.some((x) => !validName(x))
    ))
      throw Error("\u8282\u70B9\u6388\u6743\u6587\u4EF6\u683C\u5F0F\u65E0\u6548\uFF0C\u8BF7\u5728\u672C\u673A\u4FEE\u590D\u3002");
    return p;
  } catch (e) {
    if (e.code === "ENOENT")
      return { version: 1, endpoints: {} };
    throw e;
  }
}
async function setNativeNodeTrust(className, trusted, endpoint = "http://127.0.0.1:8188") {
  if (!validName(className))
    throw Error("\u9700\u8981\u7CBE\u786E\u3001\u6709\u6548\u7684\u8282\u70B9\u7C7B\u540D\uFF0C\u4E0D\u80FD\u4F7F\u7528\u901A\u914D\u7B26\u3002");
  let base = assertAllowedComfyUrl(endpoint, !1), f = policyFile(), dir = path5.dirname(f);
  if (await fs5.mkdir(dir, { recursive: !0, mode: 448 }), path5.relative(path5.resolve(dir), await fs5.realpath(dir)) !== "")
    throw Error("\u8282\u70B9\u6388\u6743\u76EE\u5F55\u5DF2\u6539\u6307\u3002");
  let unlock = await import_proper_lockfile2.default.lock(dir, {
    lockfilePath: path5.join(dir, "native-local-nodes.lock"),
    retries: { retries: 8, minTimeout: 20, maxTimeout: 80 },
    stale: 5e3
  });
  try {
    let p = await readGrants(), list = new Set(p.endpoints[base] ?? []);
    if (trusted ? list.add(className) : list.delete(className), list.size > 1024) throw Error("\u8BBE\u5907\u8282\u70B9\u6388\u6743\u6570\u91CF\u8D85\u9650\u3002");
    return list.size ? p.endpoints[base] = [...list].sort() : delete p.endpoints[base], await atomic(f, p), { endpoint: base, className, trusted };
  } finally {
    await unlock();
  }
}

// src/scoped/configure.ts
import { promises as fs8 } from "node:fs";
import path8 from "node:path";

// src/scoped/service/operator.ts
var import_proper_lockfile3 = __toESM(require_proper_lockfile(), 1);
import { promises as fs6 } from "node:fs";
import { randomBytes as randomBytes2, createHash } from "node:crypto";
import path6 from "node:path";
var digest = (v) => createHash("sha256").update(v).digest("hex"), newTicket = () => randomBytes2(24).toString("hex"), validHostId = (s) => typeof s == "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(s);
async function withOperator(k, action) {
  let dir = path6.join(dataHome(), "studios", keyOf(k));
  if (!(await fs6.stat(path6.join(dir, "state.json"))).isFile()) throw Error("\u5DE5\u4F5C\u5BA4\u4E0D\u5B58\u5728");
  let release = await import_proper_lockfile3.default.lock(dir, {
    lockfilePath: path6.join(dir, "operator.lock"),
    retries: { retries: 4, minTimeout: 20, maxTimeout: 80 },
    stale: 5e3
  });
  try {
    let file2 = path6.join(dir, "operator.json"), o = await json(file2, {}), result = await action(o);
    return await atomic(file2, o), result;
  } finally {
    await release();
  }
}

// src/scoped/service/classic-route.ts
import { promises as fs7 } from "node:fs";
import path7 from "node:path";
var import_proper_lockfile4 = __toESM(require_proper_lockfile(), 1);
var file = () => path7.join(dataHome(), "operator", "shared-notification-route.json");
async function locked(op) {
  let dir = path7.dirname(file());
  await fs7.mkdir(dir, { recursive: !0, mode: 448 });
  let release = await import_proper_lockfile4.default.lock(dir, {
    lockfilePath: path7.join(dir, "native-route.lock"),
    retries: { retries: 4, minTimeout: 20, maxTimeout: 80 },
    stale: 5e3
  });
  try {
    return await op();
  } finally {
    await release();
  }
}
async function configureShared(mode, id) {
  if (mode !== "off" && !validHostId(id)) throw Error("\u65E0\u6548\u7684\u5BBF\u4E3B\u4F1A\u8BDD\u6216\u9879\u76EE ID\u3002");
  await locked(
    () => atomic(file(), { mode, ...mode === "off" ? {} : { id }, revision: fresh(), sinceMs: Date.now() })
  );
}
async function createNativeBindTicket() {
  let ticket = newTicket();
  return await locked(
    () => atomic(file(), {
      mode: "off",
      revision: fresh(),
      sinceMs: Date.now(),
      ticketHash: digest(ticket),
      expires: Date.now() + 3e5
    })
  ), {
    ticket,
    expiresInSeconds: 300,
    hint: "\u4EC5\u5728\u76EE\u6807\u539F\u4F1A\u8BDD\u8C03\u7528 comfyui_bind_chat({ticket})\uFF0C\u7136\u540E\u5728 Studio \u8BBE\u7F6E\u4E2D\u660E\u786E\u5F00\u542F\u901A\u77E5\u3002"
  };
}

// src/scoped/configure.ts
var usage = "node dist/scoped/configure.mjs --session <\u4F1A\u8BDD\u952E> [--bind-current | --new-project <\u5BBF\u4E3B\u914D\u7F6E\u7684\u9879\u76EEID> | --disable-notifications] [--output-dir <\u672C\u5730\u76EE\u5F55>] [--models-dir <\u672C\u5730\u76EE\u5F55>] [--workflows-dir <\u672C\u5730\u76EE\u5F55>] [--trust-node <\u5BA1\u6838\u8FC7\u7684\u672C\u673A\u81EA\u5B9A\u4E49\u8282\u70B9\u7C7B> | --untrust-node <\u7C7B\u540D>] [--revoke-output-dir] [--revoke-models-dir] [--revoke-workflows-dir]\uFF1B\u672C\u673A\u81EA\u5B9A\u4E49\u8282\u70B9\uFF1A--trust-device-node <\u7C7B\u540D> | --untrust-device-node <\u7C7B\u540D> [--device-url <\u672C\u673A\u7AEF\u70B9>]\uFF1B\u521B\u5EFA\u672C\u673A\u89C6\u56FE\u6062\u590D\u7801\uFF1A--new-view-code\uFF1B\u9ED8\u8BA4 Studio \u672C\u673A\u7528\u9014\u76EE\u5F55\uFF1A\u4E0D\u52A0 --session\uFF0C\u4F7F\u7528\u76F8\u540C\u7684 --output-dir / --models-dir / --workflows-dir \u6216 --revoke-*-dir\u3002\u9ED8\u8BA4 Studio \u901A\u77E5\uFF1A\u4E0D\u52A0 --session\uFF0C\u4F7F\u7528 --bind-current | --new-project <\u9879\u76EEID> | --disable-notifications";
async function main() {
  let argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--new-view-code") {
    console.log(
      JSON.stringify({ viewCode: fresh(), hint: "\u53EF\u9009\u7684\u672C\u673A\u89C6\u56FE\u6062\u590D\u7801\u3002\u59A5\u5584\u4FDD\u7BA1\uFF1B\u4E0D\u8981\u516C\u5F00\u6216\u8BB0\u5F55\u5230\u65E5\u5FD7\u3002" })
    );
    return;
  }
  if (!argv.includes("--session") && /^--(?:revoke-)?(?:workflows|models|output)-dir$/.test(argv[0] ?? "")) {
    let entries = {};
    for (let i = 0; i < argv.length; i++) {
      let m = /^--(revoke-)?(workflows|models|output)-dir$/.exec(argv[i]);
      if (!m) throw Error(usage);
      let k = m[2];
      if (Object.hasOwn(entries, k)) throw Error("\u540C\u4E00\u7528\u9014\u4E0D\u80FD\u91CD\u590D\u6388\u6743\u3002");
      if (m[1]) entries[k] = null;
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) entries[k] = argv[++i];
      else throw Error(usage);
    }
    configureDirectories(new PluginStore(), entries), console.log(JSON.stringify({ ok: !0, updated: Object.keys(entries) }));
    return;
  }
  if (!argv.includes("--session") && ["--trust-device-node", "--untrust-device-node", "--trust-node", "--untrust-node"].includes(argv[0])) {
    if (!argv[1] || argv[1].startsWith("--") || !(argv.length === 2 || argv.length === 4 && argv[2] === "--device-url"))
      throw Error(usage);
    let trusted = argv[0] === "--trust-device-node" || argv[0] === "--trust-node";
    await setNativeNodeTrust(argv[1], trusted, argv[3]), console.log(JSON.stringify({ ok: !0, trusted }));
    return;
  }
  if (!argv.length || argv.includes("--help")) {
    console.log(usage);
    return;
  }
  if (!argv.includes("--session") && ["--bind-current", "--new-project", "--disable-notifications"].includes(argv[0])) {
    if (argv.length === 1 && argv[0] === "--bind-current")
      console.log(JSON.stringify(await createNativeBindTicket()));
    else {
      if (argv.length === 1 && argv[0] === "--disable-notifications") await configureShared("off");
      else if (argv.length === 2 && argv[0] === "--new-project") await configureShared("project", argv[1]);
      else throw Error(usage);
      console.log(JSON.stringify({ ok: !0 }));
    }
    return;
  }
  let args = {};
  for (let i = 0; i < argv.length; i++) {
    let name = argv[i];
    if (name in args) throw Error("\u91CD\u590D\u53C2\u6570");
    if ([
      "--bind-current",
      "--disable-notifications",
      "--revoke-output-dir",
      "--revoke-models-dir",
      "--revoke-workflows-dir"
    ].includes(name)) {
      args[name] = !0;
      continue;
    }
    if (![
      "--session",
      "--new-project",
      "--output-dir",
      "--workflows-dir",
      "--models-dir",
      "--trust-node",
      "--untrust-node"
    ].includes(name) || !argv[i + 1] || argv[i + 1].startsWith("--"))
      throw Error(usage);
    args[name] = argv[++i];
  }
  if (!args["--session"] || Object.keys(args).length < 2 || ["--bind-current", "--new-project", "--disable-notifications"].filter((k) => args[k]).length > 1)
    throw Error(usage);
  let result = await withOperator(String(args["--session"]), async (o) => {
    for (let [flag, field] of [
      ["--output-dir", "outputDirectory"],
      ["--models-dir", "modelsDirectory"],
      ["--workflows-dir", "workflowsDirectory"]
    ]) {
      let revoke = "--revoke-" + flag.slice(2);
      if (args[flag] && args[revoke]) throw Error("\u540C\u4E00\u76EE\u5F55\u4E0D\u80FD\u540C\u65F6\u6388\u6743\u548C\u64A4\u9500\u3002");
      if (args[revoke] && delete o[field], args[flag]) {
        let d = String(args[flag]);
        if (!path8.isAbsolute(d) || /^(?:\\\\|\/\/)/.test(d))
          throw Error("\u5FC5\u987B\u662F\u672C\u673A\u7EDD\u5BF9\u76EE\u5F55\uFF0C\u4E0D\u80FD\u662F\u7F51\u7EDC\u5171\u4EAB");
        let rp = await fs8.realpath(d);
        if (!(await fs8.stat(rp)).isDirectory()) throw Error("\u4E0D\u662F\u76EE\u5F55");
        o[field] = rp;
      }
    }
    if (args["--untrust-node"] && args["--trust-node"]) throw Error("\u540C\u4E00\u6B21\u8C03\u7528\u53EA\u9009\u62E9\u4FE1\u4EFB\u6216\u64A4\u9500\u4FE1\u4EFB\u3002");
    if (args["--untrust-node"] && (o.trustedClasses = (o.trustedClasses || []).filter((v) => v !== args["--untrust-node"])), args["--trust-node"]) {
      let n = String(args["--trust-node"]);
      if (!/^[A-Za-z0-9_.: -]{1,160}$/.test(n)) throw Error("\u8282\u70B9\u7C7B\u540D\u65E0\u6548");
      o.trustedClasses = [.../* @__PURE__ */ new Set([...o.trustedClasses || [], n])];
    }
    if ((args["--disable-notifications"] || args["--new-project"] || args["--bind-current"]) && (delete o.conversation, delete o.projectId, delete o.ticketHash, delete o.ticketExpiry, delete o.binding, delete o.workspaceDigest, o.bindingId = fresh()), args["--bind-current"]) {
      let ticket = newTicket();
      return o.ticketHash = digest(ticket), o.ticketExpiry = Date.now() + 300 * 1e3, {
        ticket,
        expiresInSeconds: 300,
        hint: "\u4EC5\u5728\u8981\u7ED1\u5B9A\u7684\u5F53\u524D Antigravity \u5BF9\u8BDD\u4F7F\u7528 comfyui_bind_chat\u3002\u7ED1\u5B9A\u540E\u53E6\u5728 Studio \u8BBE\u7F6E\u4E2D\u542F\u7528\u539F\u4F1A\u8BDD\u901A\u77E5\u3002"
      };
    }
    if (args["--new-project"]) {
      let id = args["--new-project"];
      if (!validHostId(id)) throw Error("\u65E0\u6548\u7684\u6307\u5B9A\u9879\u76EE ID");
      return o.binding = "new-session", o.projectId = id, {
        ok: !0,
        hint: "\u8BF7\u786E\u8BA4\u5BBF\u4E3B sidecars[agy-comfyui/comfyui-watcher].projectId \u5339\u914D\uFF0C\u5E76\u5728 Studio \u4E2D\u542F\u7528\u65B0\u4F1A\u8BDD\u901A\u77E5\u3002"
      };
    }
    return { ok: !0 };
  });
  console.log(JSON.stringify(result));
}
main().catch((e) => {
  console.error(e.message), process.exitCode = 1;
});
