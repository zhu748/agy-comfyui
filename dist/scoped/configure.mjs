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
    function patch(fs14) {
      constants.hasOwnProperty("O_SYMLINK") && process.version.match(/^v0\.6\.[0-2]|^v0\.5\./) && patchLchmod(fs14), fs14.lutimes || patchLutimes(fs14), fs14.chown = chownFix(fs14.chown), fs14.fchown = chownFix(fs14.fchown), fs14.lchown = chownFix(fs14.lchown), fs14.chmod = chmodFix(fs14.chmod), fs14.fchmod = chmodFix(fs14.fchmod), fs14.lchmod = chmodFix(fs14.lchmod), fs14.chownSync = chownFixSync(fs14.chownSync), fs14.fchownSync = chownFixSync(fs14.fchownSync), fs14.lchownSync = chownFixSync(fs14.lchownSync), fs14.chmodSync = chmodFixSync(fs14.chmodSync), fs14.fchmodSync = chmodFixSync(fs14.fchmodSync), fs14.lchmodSync = chmodFixSync(fs14.lchmodSync), fs14.stat = statFix(fs14.stat), fs14.fstat = statFix(fs14.fstat), fs14.lstat = statFix(fs14.lstat), fs14.statSync = statFixSync(fs14.statSync), fs14.fstatSync = statFixSync(fs14.fstatSync), fs14.lstatSync = statFixSync(fs14.lstatSync), fs14.chmod && !fs14.lchmod && (fs14.lchmod = function(path14, mode, cb) {
        cb && process.nextTick(cb);
      }, fs14.lchmodSync = function() {
      }), fs14.chown && !fs14.lchown && (fs14.lchown = function(path14, uid, gid, cb) {
        cb && process.nextTick(cb);
      }, fs14.lchownSync = function() {
      }), platform === "win32" && (fs14.rename = typeof fs14.rename != "function" ? fs14.rename : (function(fs$rename) {
        function rename(from, to, cb) {
          var start = Date.now(), backoff = 0;
          fs$rename(from, to, function CB(er) {
            if (er && (er.code === "EACCES" || er.code === "EPERM" || er.code === "EBUSY") && Date.now() - start < 6e4) {
              setTimeout(function() {
                fs14.stat(to, function(stater, st) {
                  stater && stater.code === "ENOENT" ? fs$rename(from, to, CB) : cb(er);
                });
              }, backoff), backoff < 100 && (backoff += 10);
              return;
            }
            cb && cb(er);
          });
        }
        return Object.setPrototypeOf && Object.setPrototypeOf(rename, fs$rename), rename;
      })(fs14.rename)), fs14.read = typeof fs14.read != "function" ? fs14.read : (function(fs$read) {
        function read(fd2, buffer, offset, length, position, callback_) {
          var callback;
          if (callback_ && typeof callback_ == "function") {
            var eagCounter = 0;
            callback = function(er, _, __) {
              if (er && er.code === "EAGAIN" && eagCounter < 10)
                return eagCounter++, fs$read.call(fs14, fd2, buffer, offset, length, position, callback);
              callback_.apply(this, arguments);
            };
          }
          return fs$read.call(fs14, fd2, buffer, offset, length, position, callback);
        }
        return Object.setPrototypeOf && Object.setPrototypeOf(read, fs$read), read;
      })(fs14.read), fs14.readSync = typeof fs14.readSync != "function" ? fs14.readSync : /* @__PURE__ */ (function(fs$readSync) {
        return function(fd2, buffer, offset, length, position) {
          for (var eagCounter = 0; ; )
            try {
              return fs$readSync.call(fs14, fd2, buffer, offset, length, position);
            } catch (er) {
              if (er.code === "EAGAIN" && eagCounter < 10) {
                eagCounter++;
                continue;
              }
              throw er;
            }
        };
      })(fs14.readSync);
      function patchLchmod(fs15) {
        fs15.lchmod = function(path14, mode, callback) {
          fs15.open(
            path14,
            constants.O_WRONLY | constants.O_SYMLINK,
            mode,
            function(err2, fd2) {
              if (err2) {
                callback && callback(err2);
                return;
              }
              fs15.fchmod(fd2, mode, function(err3) {
                fs15.close(fd2, function(err22) {
                  callback && callback(err3 || err22);
                });
              });
            }
          );
        }, fs15.lchmodSync = function(path14, mode) {
          var fd2 = fs15.openSync(path14, constants.O_WRONLY | constants.O_SYMLINK, mode), threw = !0, ret;
          try {
            ret = fs15.fchmodSync(fd2, mode), threw = !1;
          } finally {
            if (threw)
              try {
                fs15.closeSync(fd2);
              } catch {
              }
            else
              fs15.closeSync(fd2);
          }
          return ret;
        };
      }
      function patchLutimes(fs15) {
        constants.hasOwnProperty("O_SYMLINK") && fs15.futimes ? (fs15.lutimes = function(path14, at, mt, cb) {
          fs15.open(path14, constants.O_SYMLINK, function(er, fd2) {
            if (er) {
              cb && cb(er);
              return;
            }
            fs15.futimes(fd2, at, mt, function(er2) {
              fs15.close(fd2, function(er22) {
                cb && cb(er2 || er22);
              });
            });
          });
        }, fs15.lutimesSync = function(path14, at, mt) {
          var fd2 = fs15.openSync(path14, constants.O_SYMLINK), ret, threw = !0;
          try {
            ret = fs15.futimesSync(fd2, at, mt), threw = !1;
          } finally {
            if (threw)
              try {
                fs15.closeSync(fd2);
              } catch {
              }
            else
              fs15.closeSync(fd2);
          }
          return ret;
        }) : fs15.futimes && (fs15.lutimes = function(_a2, _b2, _c, cb) {
          cb && process.nextTick(cb);
        }, fs15.lutimesSync = function() {
        });
      }
      function chmodFix(orig) {
        return orig && function(target, mode, cb) {
          return orig.call(fs14, target, mode, function(er) {
            chownErOk(er) && (er = null), cb && cb.apply(this, arguments);
          });
        };
      }
      function chmodFixSync(orig) {
        return orig && function(target, mode) {
          try {
            return orig.call(fs14, target, mode);
          } catch (er) {
            if (!chownErOk(er)) throw er;
          }
        };
      }
      function chownFix(orig) {
        return orig && function(target, uid, gid, cb) {
          return orig.call(fs14, target, uid, gid, function(er) {
            chownErOk(er) && (er = null), cb && cb.apply(this, arguments);
          });
        };
      }
      function chownFixSync(orig) {
        return orig && function(target, uid, gid) {
          try {
            return orig.call(fs14, target, uid, gid);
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
          return options ? orig.call(fs14, target, options, callback) : orig.call(fs14, target, callback);
        };
      }
      function statFixSync(orig) {
        return orig && function(target, options) {
          var stats = options ? orig.call(fs14, target, options) : orig.call(fs14, target);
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
    function legacy(fs14) {
      return {
        ReadStream,
        WriteStream
      };
      function ReadStream(path14, options) {
        if (!(this instanceof ReadStream)) return new ReadStream(path14, options);
        Stream.call(this);
        var self = this;
        this.path = path14, this.fd = null, this.readable = !0, this.paused = !1, this.flags = "r", this.mode = 438, this.bufferSize = 64 * 1024, options = options || {};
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
        fs14.open(this.path, this.flags, this.mode, function(err2, fd2) {
          if (err2) {
            self.emit("error", err2), self.readable = !1;
            return;
          }
          self.fd = fd2, self.emit("open", fd2), self._read();
        });
      }
      function WriteStream(path14, options) {
        if (!(this instanceof WriteStream)) return new WriteStream(path14, options);
        Stream.call(this), this.path = path14, this.fd = null, this.writable = !0, this.flags = "w", this.encoding = "binary", this.mode = 438, this.bytesWritten = 0, options = options || {};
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
        this.busy = !1, this._queue = [], this.fd === null && (this._open = fs14.open, this._queue.push([this._open, this.path, this.flags, this.mode, void 0]), this.flush());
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
    var fs14 = __require("fs"), polyfills = require_polyfills(), legacy = require_legacy_streams(), clone = require_clone(), util = __require("util"), gracefulQueue, previousSymbol;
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
    fs14[gracefulQueue] || (queue = global[gracefulQueue] || [], publishQueue(fs14, queue), fs14.close = (function(fs$close) {
      function close(fd2, cb) {
        return fs$close.call(fs14, fd2, function(err2) {
          err2 || resetQueue(), typeof cb == "function" && cb.apply(this, arguments);
        });
      }
      return Object.defineProperty(close, previousSymbol, {
        value: fs$close
      }), close;
    })(fs14.close), fs14.closeSync = (function(fs$closeSync) {
      function closeSync(fd2) {
        fs$closeSync.apply(fs14, arguments), resetQueue();
      }
      return Object.defineProperty(closeSync, previousSymbol, {
        value: fs$closeSync
      }), closeSync;
    })(fs14.closeSync), /\bgfs4\b/i.test(process.env.NODE_DEBUG || "") && process.on("exit", function() {
      debug(fs14[gracefulQueue]), __require("assert").equal(fs14[gracefulQueue].length, 0);
    }));
    var queue;
    global[gracefulQueue] || publishQueue(global, fs14[gracefulQueue]);
    module.exports = patch(clone(fs14));
    process.env.TEST_GRACEFUL_FS_GLOBAL_PATCH && !fs14.__patched && (module.exports = patch(fs14), fs14.__patched = !0);
    function patch(fs15) {
      polyfills(fs15), fs15.gracefulify = patch, fs15.createReadStream = createReadStream, fs15.createWriteStream = createWriteStream;
      var fs$readFile = fs15.readFile;
      fs15.readFile = readFile;
      function readFile(path14, options, cb) {
        return typeof options == "function" && (cb = options, options = null), go$readFile(path14, options, cb);
        function go$readFile(path15, options2, cb2, startTime) {
          return fs$readFile(path15, options2, function(err2) {
            err2 && (err2.code === "EMFILE" || err2.code === "ENFILE") ? enqueue([go$readFile, [path15, options2, cb2], err2, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      var fs$writeFile = fs15.writeFile;
      fs15.writeFile = writeFile;
      function writeFile(path14, data, options, cb) {
        return typeof options == "function" && (cb = options, options = null), go$writeFile(path14, data, options, cb);
        function go$writeFile(path15, data2, options2, cb2, startTime) {
          return fs$writeFile(path15, data2, options2, function(err2) {
            err2 && (err2.code === "EMFILE" || err2.code === "ENFILE") ? enqueue([go$writeFile, [path15, data2, options2, cb2], err2, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      var fs$appendFile = fs15.appendFile;
      fs$appendFile && (fs15.appendFile = appendFile);
      function appendFile(path14, data, options, cb) {
        return typeof options == "function" && (cb = options, options = null), go$appendFile(path14, data, options, cb);
        function go$appendFile(path15, data2, options2, cb2, startTime) {
          return fs$appendFile(path15, data2, options2, function(err2) {
            err2 && (err2.code === "EMFILE" || err2.code === "ENFILE") ? enqueue([go$appendFile, [path15, data2, options2, cb2], err2, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      var fs$copyFile = fs15.copyFile;
      fs$copyFile && (fs15.copyFile = copyFile);
      function copyFile(src, dest, flags, cb) {
        return typeof flags == "function" && (cb = flags, flags = 0), go$copyFile(src, dest, flags, cb);
        function go$copyFile(src2, dest2, flags2, cb2, startTime) {
          return fs$copyFile(src2, dest2, flags2, function(err2) {
            err2 && (err2.code === "EMFILE" || err2.code === "ENFILE") ? enqueue([go$copyFile, [src2, dest2, flags2, cb2], err2, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      var fs$readdir = fs15.readdir;
      fs15.readdir = readdir;
      var noReaddirOptionVersions = /^v[0-5]\./;
      function readdir(path14, options, cb) {
        typeof options == "function" && (cb = options, options = null);
        var go$readdir = noReaddirOptionVersions.test(process.version) ? function(path15, options2, cb2, startTime) {
          return fs$readdir(path15, fs$readdirCallback(
            path15,
            options2,
            cb2,
            startTime
          ));
        } : function(path15, options2, cb2, startTime) {
          return fs$readdir(path15, options2, fs$readdirCallback(
            path15,
            options2,
            cb2,
            startTime
          ));
        };
        return go$readdir(path14, options, cb);
        function fs$readdirCallback(path15, options2, cb2, startTime) {
          return function(err2, files) {
            err2 && (err2.code === "EMFILE" || err2.code === "ENFILE") ? enqueue([
              go$readdir,
              [path15, options2, cb2],
              err2,
              startTime || Date.now(),
              Date.now()
            ]) : (files && files.sort && files.sort(), typeof cb2 == "function" && cb2.call(this, err2, files));
          };
        }
      }
      if (process.version.substr(0, 4) === "v0.8") {
        var legStreams = legacy(fs15);
        ReadStream = legStreams.ReadStream, WriteStream = legStreams.WriteStream;
      }
      var fs$ReadStream = fs15.ReadStream;
      fs$ReadStream && (ReadStream.prototype = Object.create(fs$ReadStream.prototype), ReadStream.prototype.open = ReadStream$open);
      var fs$WriteStream = fs15.WriteStream;
      fs$WriteStream && (WriteStream.prototype = Object.create(fs$WriteStream.prototype), WriteStream.prototype.open = WriteStream$open), Object.defineProperty(fs15, "ReadStream", {
        get: function() {
          return ReadStream;
        },
        set: function(val) {
          ReadStream = val;
        },
        enumerable: !0,
        configurable: !0
      }), Object.defineProperty(fs15, "WriteStream", {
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
      Object.defineProperty(fs15, "FileReadStream", {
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
      Object.defineProperty(fs15, "FileWriteStream", {
        get: function() {
          return FileWriteStream;
        },
        set: function(val) {
          FileWriteStream = val;
        },
        enumerable: !0,
        configurable: !0
      });
      function ReadStream(path14, options) {
        return this instanceof ReadStream ? (fs$ReadStream.apply(this, arguments), this) : ReadStream.apply(Object.create(ReadStream.prototype), arguments);
      }
      function ReadStream$open() {
        var that = this;
        open(that.path, that.flags, that.mode, function(err2, fd2) {
          err2 ? (that.autoClose && that.destroy(), that.emit("error", err2)) : (that.fd = fd2, that.emit("open", fd2), that.read());
        });
      }
      function WriteStream(path14, options) {
        return this instanceof WriteStream ? (fs$WriteStream.apply(this, arguments), this) : WriteStream.apply(Object.create(WriteStream.prototype), arguments);
      }
      function WriteStream$open() {
        var that = this;
        open(that.path, that.flags, that.mode, function(err2, fd2) {
          err2 ? (that.destroy(), that.emit("error", err2)) : (that.fd = fd2, that.emit("open", fd2));
        });
      }
      function createReadStream(path14, options) {
        return new fs15.ReadStream(path14, options);
      }
      function createWriteStream(path14, options) {
        return new fs15.WriteStream(path14, options);
      }
      var fs$open = fs15.open;
      fs15.open = open;
      function open(path14, flags, mode, cb) {
        return typeof mode == "function" && (cb = mode, mode = null), go$open(path14, flags, mode, cb);
        function go$open(path15, flags2, mode2, cb2, startTime) {
          return fs$open(path15, flags2, mode2, function(err2, fd2) {
            err2 && (err2.code === "EMFILE" || err2.code === "ENFILE") ? enqueue([go$open, [path15, flags2, mode2, cb2], err2, startTime || Date.now(), Date.now()]) : typeof cb2 == "function" && cb2.apply(this, arguments);
          });
        }
      }
      return fs15;
    }
    function enqueue(elem) {
      debug("ENQUEUE", elem[0].name, elem[1]), fs14[gracefulQueue].push(elem), retry();
    }
    var retryTimer;
    function resetQueue() {
      for (var now = Date.now(), i = 0; i < fs14[gracefulQueue].length; ++i)
        fs14[gracefulQueue][i].length > 2 && (fs14[gracefulQueue][i][3] = now, fs14[gracefulQueue][i][4] = now);
      retry();
    }
    function retry() {
      if (clearTimeout(retryTimer), retryTimer = void 0, fs14[gracefulQueue].length !== 0) {
        var elem = fs14[gracefulQueue].shift(), fn = elem[0], args = elem[1], err2 = elem[2], startTime = elem[3], lastTime = elem[4];
        if (startTime === void 0)
          debug("RETRY", fn.name, args), fn.apply(null, args);
        else if (Date.now() - startTime >= 6e4) {
          debug("TIMEOUT", fn.name, args);
          var cb = args.pop();
          typeof cb == "function" && cb.call(null, err2);
        } else {
          var sinceAttempt = Date.now() - lastTime, sinceStart = Math.max(lastTime - startTime, 1), desiredDelay = Math.min(sinceStart * 1.2, 100);
          sinceAttempt >= desiredDelay ? (debug("RETRY", fn.name, args), fn.apply(null, args.concat([startTime]))) : fs14[gracefulQueue].push(elem);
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
    RetryOperation.prototype.retry = function(err2) {
      if (this._timeout && clearTimeout(this._timeout), !err2)
        return !1;
      var currentTime = (/* @__PURE__ */ new Date()).getTime();
      if (err2 && currentTime - this._operationStart >= this._maxRetryTime)
        return this._errors.unshift(new Error("RetryOperation timeout occurred")), !1;
      this._errors.push(err2);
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
          args.push(function(err2) {
            op.retry(err2) || (err2 && (arguments[0] = op.mainError()), callback.apply(this, arguments));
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
    function probe(file2, fs14, callback) {
      let cachedPrecision = fs14[cacheSymbol];
      if (cachedPrecision)
        return fs14.stat(file2, (err2, stat2) => {
          if (err2)
            return callback(err2);
          callback(null, stat2.mtime, cachedPrecision);
        });
      let mtime = new Date(Math.ceil(Date.now() / 1e3) * 1e3 + 5);
      fs14.utimes(file2, mtime, mtime, (err2) => {
        if (err2)
          return callback(err2);
        fs14.stat(file2, (err3, stat2) => {
          if (err3)
            return callback(err3);
          let precision = stat2.mtime.getTime() % 1e3 === 0 ? "s" : "ms";
          Object.defineProperty(fs14, cacheSymbol, { value: precision }), callback(null, stat2.mtime, precision);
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
    var path14 = __require("path"), fs14 = require_graceful_fs(), retry = require_retry2(), onExit = require_signal_exit(), mtimePrecision = require_mtime_precision(), locks6 = {};
    function getLockFile(file2, options) {
      return options.lockfilePath || `${file2}.lock`;
    }
    function resolveCanonicalPath(file2, options, callback) {
      if (!options.realpath)
        return callback(null, path14.resolve(file2));
      options.fs.realpath(file2, callback);
    }
    function acquireLock(file2, options, callback) {
      let lockfilePath = getLockFile(file2, options);
      options.fs.mkdir(lockfilePath, (err2) => {
        if (!err2)
          return mtimePrecision.probe(lockfilePath, options.fs, (err3, mtime, mtimePrecision2) => {
            if (err3)
              return options.fs.rmdir(lockfilePath, () => {
              }), callback(err3);
            callback(null, mtime, mtimePrecision2);
          });
        if (err2.code !== "EEXIST")
          return callback(err2);
        if (options.stale <= 0)
          return callback(Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED", file: file2 }));
        options.fs.stat(lockfilePath, (err3, stat2) => {
          if (err3)
            return err3.code === "ENOENT" ? acquireLock(file2, { ...options, stale: 0 }, callback) : callback(err3);
          if (!isLockStale(stat2, options))
            return callback(Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED", file: file2 }));
          removeLock(file2, options, (err4) => {
            if (err4)
              return callback(err4);
            acquireLock(file2, { ...options, stale: 0 }, callback);
          });
        });
      });
    }
    function isLockStale(stat2, options) {
      return stat2.mtime.getTime() < Date.now() - options.stale;
    }
    function removeLock(file2, options, callback) {
      options.fs.rmdir(getLockFile(file2, options), (err2) => {
        if (err2 && err2.code !== "ENOENT")
          return callback(err2);
        callback();
      });
    }
    function updateLock(file2, options) {
      let lock2 = locks6[file2];
      lock2.updateTimeout || (lock2.updateDelay = lock2.updateDelay || options.update, lock2.updateTimeout = setTimeout(() => {
        lock2.updateTimeout = null, options.fs.stat(lock2.lockfilePath, (err2, stat2) => {
          let isOverThreshold = lock2.lastUpdate + options.stale < Date.now();
          if (err2)
            return err2.code === "ENOENT" || isOverThreshold ? setLockAsCompromised(file2, lock2, Object.assign(err2, { code: "ECOMPROMISED" })) : (lock2.updateDelay = 1e3, updateLock(file2, options));
          if (!(lock2.mtime.getTime() === stat2.mtime.getTime()))
            return setLockAsCompromised(
              file2,
              lock2,
              Object.assign(
                new Error("Unable to update lock within the stale threshold"),
                { code: "ECOMPROMISED" }
              )
            );
          let mtime = mtimePrecision.getMtime(lock2.mtimePrecision);
          options.fs.utimes(lock2.lockfilePath, mtime, mtime, (err3) => {
            let isOverThreshold2 = lock2.lastUpdate + options.stale < Date.now();
            if (!lock2.released) {
              if (err3)
                return err3.code === "ENOENT" || isOverThreshold2 ? setLockAsCompromised(file2, lock2, Object.assign(err3, { code: "ECOMPROMISED" })) : (lock2.updateDelay = 1e3, updateLock(file2, options));
              lock2.mtime = mtime, lock2.lastUpdate = Date.now(), lock2.updateDelay = null, updateLock(file2, options);
            }
          });
        });
      }, lock2.updateDelay), lock2.updateTimeout.unref && lock2.updateTimeout.unref());
    }
    function setLockAsCompromised(file2, lock2, err2) {
      lock2.released = !0, lock2.updateTimeout && clearTimeout(lock2.updateTimeout), locks6[file2] === lock2 && delete locks6[file2], lock2.options.onCompromised(err2);
    }
    function lock(file2, options, callback) {
      options = {
        stale: 1e4,
        update: null,
        realpath: !0,
        retries: 0,
        fs: fs14,
        onCompromised: (err2) => {
          throw err2;
        },
        ...options
      }, options.retries = options.retries || 0, options.retries = typeof options.retries == "number" ? { retries: options.retries } : options.retries, options.stale = Math.max(options.stale || 0, 2e3), options.update = options.update == null ? options.stale / 2 : options.update || 0, options.update = Math.max(Math.min(options.update, options.stale / 2), 1e3), resolveCanonicalPath(file2, options, (err2, file3) => {
        if (err2)
          return callback(err2);
        let operation = retry.operation(options.retries);
        operation.attempt(() => {
          acquireLock(file3, options, (err3, mtime, mtimePrecision2) => {
            if (operation.retry(err3))
              return;
            if (err3)
              return callback(operation.mainError());
            let lock2 = locks6[file3] = {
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
        fs: fs14,
        realpath: !0,
        ...options
      }, resolveCanonicalPath(file2, options, (err2, file3) => {
        if (err2)
          return callback(err2);
        let lock2 = locks6[file3];
        if (!lock2)
          return callback(Object.assign(new Error("Lock is not acquired/owned by you"), { code: "ENOTACQUIRED" }));
        lock2.updateTimeout && clearTimeout(lock2.updateTimeout), lock2.released = !0, delete locks6[file3], removeLock(file3, options, callback);
      });
    }
    function check(file2, options, callback) {
      options = {
        stale: 1e4,
        realpath: !0,
        fs: fs14,
        ...options
      }, options.stale = Math.max(options.stale || 0, 2e3), resolveCanonicalPath(file2, options, (err2, file3) => {
        if (err2)
          return callback(err2);
        options.fs.stat(getLockFile(file3, options), (err3, stat2) => err3 ? err3.code === "ENOENT" ? callback(null, !1) : callback(err3) : callback(null, !isLockStale(stat2, options)));
      });
    }
    function getLocks() {
      return locks6;
    }
    onExit(() => {
      for (let file2 in locks6) {
        let options = locks6[file2].options;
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
    var fs14 = require_graceful_fs();
    function createSyncFs(fs15) {
      let methods = ["mkdir", "realpath", "stat", "rmdir", "utimes"], newFs = { ...fs15 };
      return methods.forEach((method) => {
        newFs[method] = (...args) => {
          let callback = args.pop(), ret;
          try {
            ret = fs15[`${method}Sync`](...args);
          } catch (err2) {
            return callback(err2);
          }
          callback(null, ret);
        };
      }), newFs;
    }
    function toPromise(method) {
      return (...args) => new Promise((resolve, reject) => {
        args.push((err2, result) => {
          err2 ? reject(err2) : resolve(result);
        }), method(...args);
      });
    }
    function toSync(method) {
      return (...args) => {
        let err2, result;
        if (args.push((_err, _result) => {
          err2 = _err, result = _result;
        }), method(...args), err2)
          throw err2;
        return result;
      };
    }
    function toSyncOptions(options) {
      if (options = { ...options }, options.fs = createSyncFs(options.fs || fs14), typeof options.retries == "number" && options.retries > 0 || options.retries && typeof options.retries.retries == "number" && options.retries.retries > 0)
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
import fs4 from "node:fs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import path4 from "node:path";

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

// src/comfyui/discovery.ts
var LOOPBACK_HOSTS = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
var MAX_PORT_LOCK_BYTES = 64 * 1024;
function normalizeBaseUrl(rawUrl) {
  let trimmed = rawUrl.trim(), withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`, parsed = new URL(withProto);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error(`Unsupported protocol "${parsed.protocol}" for ComfyUI URL. Only http/https allowed.`);
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error("ComfyUI endpoint must not contain credentials, a query, or a fragment.");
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

// src/jobs/batch-terminal.ts
import fs3 from "node:fs";
import path3 from "node:path";

// src/config/paths.ts
import fs2 from "node:fs";

// src/scoped/service/common.ts
import { promises as fs } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
var VERSION = "0.0.2", KEY = /^[a-f0-9]{32}$/, fresh = () => randomBytes(16).toString("hex");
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
    fs2.writeFileSync(tmpPath, data, { flag: "wx", mode: 384 });
    let delays = process.platform === "win32" ? [10, 20, 30, 40, 50, 50, 50, 50] : [];
    for (let attempt = 0; ; attempt++)
      try {
        fs2.renameSync(tmpPath, targetPath);
        break;
      } catch (error) {
        if (attempt >= delays.length || !["EPERM", "EBUSY", "EACCES"].includes(error.code ?? ""))
          throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
      }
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
  return rel === "" || rel !== ".." && !rel.startsWith(".." + path2.sep) && !path2.isAbsolute(rel);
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
      } catch (err2) {
        if (err2.code !== "ENOENT") throw err2;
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

// src/jobs/batch-terminal.ts
var batchIdPattern = /^batch_[a-f0-9]{32}$/, managedJobIdPattern = /^job_[a-f0-9]{32}$/, isBatchJobTerminal = (status) => status === "completed" || status === "failed" || status === "canceled", maxProofBytes = 4096;
function evidencePath(dataDir, id, create) {
  if (!batchIdPattern.test(id.batchId) || !managedJobIdPattern.test(id.jobId) || !id.scope || !id.endpoint)
    throw Error("Invalid managed batch job identity.");
  let dir = fs3.realpathSync(dataDir);
  for (let segment of ["managed-batch-terminal", id.batchId]) {
    if (dir = path3.join(dir, segment), create)
      try {
        fs3.mkdirSync(dir, { mode: 448 });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
    if (!fs3.lstatSync(dir).isDirectory() || fs3.realpathSync(dir) !== dir)
      throw Error("Invalid managed batch evidence directory.");
  }
  return path3.join(dir, id.jobId + ".json");
}
function persistBatchTerminal(dataDir, job) {
  if (!job.managedBatchId) return !0;
  if (!job.studioScope || !job.comfyUrl || !isBatchJobTerminal(job.status)) return !1;
  let id = { batchId: job.managedBatchId, jobId: job.id, scope: job.studioScope, endpoint: job.comfyUrl };
  try {
    let proof = { version: 1, ...id, status: job.status };
    return Buffer.byteLength(JSON.stringify(proof, null, 2)) > maxProofBytes ? !1 : (atomicWriteJson(evidencePath(dataDir, id, !0), proof), !0);
  } catch {
    return !1;
  }
}

// src/shared/text-output.ts
var TEXT_OUTPUT_LIMITS = Object.freeze({ maxUnits: 8192, maxNodes: 20, chunkUnits: 2048 });
var isTextOutputNodeId = (id) => typeof id == "string" && /^[A-Za-z0-9._:-]{1,240}$/.test(id) && ![".", "..", "__proto__", "prototype", "constructor"].includes(id);

// src/jobs/text-retention.ts
var newTextRetention = () => ({ version: 1, evictedNodeIds: [], olderEvictions: !1 });
function retentionOf(job) {
  let state = job.textRetention;
  return state?.version !== 1 || !Array.isArray(state.evictedNodeIds) ? { ...newTextRetention(), legacyUnknown: !0 } : {
    version: 1,
    evictedNodeIds: state.evictedNodeIds.slice(-TEXT_OUTPUT_LIMITS.maxNodes).filter(isTextOutputNodeId),
    olderEvictions: state.olderEvictions === !0 || state.evictedNodeIds.length > TEXT_OUTPUT_LIMITS.maxNodes,
    ...state.legacyUnknown ? { legacyUnknown: !0 } : {}
  };
}
function recordEviction(state, nodeId) {
  if (!isTextOutputNodeId(nodeId)) {
    state.olderEvictions = !0;
    return;
  }
  state.evictedNodeIds.includes(nodeId) || (state.evictedNodeIds.length >= TEXT_OUTPUT_LIMITS.maxNodes && (state.evictedNodeIds.shift(), state.olderEvictions = !0), state.evictedNodeIds.push(nodeId));
}
function archiveJobText(job) {
  if (!job.textOutputs?.length && !job.textRetention) return;
  let state = retentionOf(job);
  for (let entry of job.textOutputs?.slice(0, TEXT_OUTPUT_LIMITS.maxNodes) ?? [])
    recordEviction(state, entry.nodeId);
  return (job.textOutputs?.length ?? 0) > TEXT_OUTPUT_LIMITS.maxNodes && (state.olderEvictions = !0), state;
}

// src/workflows/conditioning.ts
var ZERO_CONDITIONING = "ConditioningZeroOut", conditioningRoutes = new Map([
  [ZERO_CONDITIONING, [["conditioning"]]],
  ["ConditioningCombine", [["conditioning_1", "conditioning_2"]]],
  ["ConditioningConcat", [["conditioning_to", "conditioning_from"]]],
  ["ConditioningAverage", [["conditioning_to", "conditioning_from"]]],
  ...[
    "ConditioningMultiply",
    "ConditioningSetArea",
    "ConditioningSetAreaPercentage",
    "ConditioningSetAreaStrength",
    "ConditioningSetMask",
    "ConditioningSetTimestepRange",
    "FluxGuidance",
    "ControlNetApply",
    "StyleModelApply",
    "ReferenceLatent",
    "FluxKontextMultiReferenceLatentMethod",
    "ConditioningSetAreaPercentageVideo",
    "FluxDisableGuidance"
  ].map((name) => [name, [["conditioning"]]]),
  ["ConditioningSetProperties", [["cond_NEW"]]],
  ["ConditioningSetPropertiesAndCombine", [["cond", "cond_NEW"]]],
  ["ConditioningSetDefaultCombine", [["cond", "cond_DEFAULT"]]],
  ["PairConditioningSetProperties", [["positive_NEW"], ["negative_NEW"]]],
  ["PairConditioningSetPropertiesAndCombine", [["positive", "positive_NEW"], ["negative", "negative_NEW"]]],
  ["PairConditioningCombine", [["positive_A", "positive_B"], ["negative_A", "negative_B"]]],
  ["PairConditioningSetDefaultCombine", [["positive", "positive_DEFAULT"], ["negative", "negative_DEFAULT"]]],
  // The negative output of ReferenceMultiLatent falls back to positive when its optional input is absent.
  ["ReferenceMultiLatent", [["positive"], ["negative"]]],
  ...[
    "ControlNetApplyAdvanced",
    "ControlNetApplySD3",
    "InpaintModelConditioning",
    "InstructPixToPixConditioning",
    "SD_4XUpscale_Conditioning",
    "LTXVConditioning",
    "LTXVAddGuide",
    "LTXVAddLatentGuide",
    "LTXVCropGuides",
    "WanImageToVideo",
    "WanFirstLastFrameToVideo",
    "WanVaceToVideo",
    "WanCameraImageToVideo",
    "ConditioningStableAudio",
    "ConditioningStableAudioSeconds",
    "ControlNetInpaintingAliMamaApply",
    "LTXVImgToVideo",
    "WanFunControlToVideo",
    "Wan22FunControlToVideo",
    "WanFunInpaintToVideo",
    "Kandinsky5ImageToVideo"
  ].map((name) => [name, [["positive"], ["negative"]]]),
  // The first output is the patched MODEL. It does not carry either prompt.
  ["LTXVReferenceAudio", [[], ["positive"], ["negative"]]],
  ["WanPhantomSubjectToVideo", [["positive"], ["negative"], ["negative"]]]
]), textFieldsByNode = /* @__PURE__ */ new Map([
  ["CLIPTextEncode", ["text"]],
  ["CLIPTextEncodeSDXL", ["text_g", "text_l"]],
  ["CLIPTextEncodeSDXLRefiner", ["text"]],
  ["CLIPTextEncodeFlux", ["clip_l", "t5xxl"]],
  ["CLIPTextEncodeSD3", ["clip_l", "clip_g", "t5xxl"]],
  ["CLIPTextEncodeHiDream", ["clip_l", "clip_g", "t5xxl", "llama"]],
  ["CLIPTextEncodeHunyuanDiT", ["bert", "mt5xl"]],
  ["CLIPTextEncodeKandinsky5", ["clip_l", "qwen25_7b"]],
  ["CLIPTextEncodeLumina2", ["user_prompt"]],
  ["CLIPTextEncodePixArtAlpha", ["text"]]
]), textNodes = new Set(textFieldsByNode.keys()), conditioningPromptInputNames = [...new Set([...textFieldsByNode.values()].flat())], primitiveTextNodes = /* @__PURE__ */ new Set(["PrimitiveString", "PrimitiveStringMultiline"]);
var coreNonOutput = /* @__PURE__ */ new Set([
  ...textNodes,
  ...primitiveTextNodes,
  ...conditioningRoutes.keys(),
  "KSampler",
  "KSamplerAdvanced",
  "SamplerCustom",
  "SamplerCustomAdvanced",
  "BasicGuider",
  "CFGGuider",
  "DualCFGGuider",
  "PerpNegGuider",
  "VAEDecode",
  "VAEDecodeTiled"
]);

// src/workflows/seed.ts
var MAX_SEED = (1n << 64n) - 1n;

// src/workflows/params.ts
function promptKey(negative, field) {
  return field === "text" ? negative ? "negative_prompt" : "positive_prompt" : `${negative ? "negative" : "positive"}_${field}`;
}
var friendlyPromptKeys = /* @__PURE__ */ new Set([
  "prompt",
  "positive_prompt",
  "negative_prompt",
  ...conditioningPromptInputNames.flatMap((field) => [promptKey(!1, field), promptKey(!0, field)])
]);
function withRegionCoordinates(graph, params) {
  let extra = [], keys = new Set(params.map((param) => param.key));
  for (let [nodeId, node] of Object.entries(graph ?? {})) {
    let nodeType = node?.class_type;
    if (!(nodeType !== "ImageCrop" && nodeType !== "ImageCompositeMasked" && nodeType !== "CropMask"))
      for (let inputName of ["x", "y"]) {
        let key = `${nodeId}.${inputName}`, value = node.inputs?.[inputName];
        !Number.isSafeInteger(value) || value < 0 || keys.has(key) || params.some((param) => param.nodeId === nodeId && param.inputName === inputName) || extra.push({
          key,
          inputName,
          nodeId,
          nodeType,
          kind: "number",
          valueType: "integer",
          label: `${nodeType} ${inputName.toUpperCase()}`,
          labelZh: `${nodeType === "ImageCompositeMasked" ? "\u8D34\u56DE" : "\u88C1\u5207"} ${inputName.toUpperCase()} \u5750\u6807`,
          defaultValue: value,
          currentValue: value,
          min: 0,
          step: 1
        });
      }
  }
  return extra.length ? [...params, ...extra] : params;
}
var randomSeedRequest = Symbol("random Seed request");

// src/store/store.ts
var MAX_WORKFLOW_TIME = Date.parse("9999-12-31T23:59:59.999Z"), workflowTime = (v) => {
  let n = typeof v == "string" ? Date.parse(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_WORKFLOW_TIME ? n : 0;
}, WorkflowVariantStoreError = class extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
    this.name = "WorkflowVariantStoreError";
  }
}, WorkflowRevisionConflictError = class extends Error {
  constructor(currentUpdatedAt) {
    super("\u5DE5\u4F5C\u6D41\u5DF2\u88AB\u66F4\u65B0\u6216\u5220\u9664\uFF0C\u8BF7\u91CD\u65B0\u8BFB\u53D6\u540E\u518D\u7F16\u8F91\u3002");
    this.currentUpdatedAt = currentUpdatedAt;
    this.name = "WorkflowRevisionConflictError";
  }
}, variantId = (id) => /^[\p{L}\p{N}_-]{1,64}$/u.test(id) && !/^(?:__proto__|constructor|prototype|con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(id), variantIdKey = (id) => id.normalize("NFC").toLowerCase();
function createDefaultSettings(paths) {
  return {
    comfyUrl: process.env.COMFYUI_URL || "http://127.0.0.1:8188",
    autoDetect: !0,
    allowRemote: !1,
    extraAllowedDirs: [],
    outputArchiveDir: paths.outputsDir,
    archiveOutputs: !0,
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
  initialized = !1;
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
      return this.reload(this.initialized), fn();
    } finally {
      this.locked = !1, release();
    }
  }
  fileStamp() {
    let st = fs4.statSync(this.paths.storeFile, { bigint: !0 });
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
      fs4.existsSync(this.paths.storeFile) || this.save();
    }), this.initialized = !0;
  }
  load() {
    this.reload();
  }
  reload(required = !1) {
    if (!fs4.existsSync(this.paths.storeFile)) {
      if (required) throw Error("Shared store is unavailable; restore the index before changing saved data.");
      return;
    }
    try {
      let stamp = this.fileStamp(), raw = JSON.parse(
        fs4.readFileSync(this.paths.storeFile, "utf8")
      ), isMap = (v) => v != null && typeof v == "object" && !Array.isArray(v);
      if (!raw || raw.version !== 1 || !isMap(raw.settings) || !isMap(raw.jobs) || !isMap(raw.workflows) || !isMap(raw.assets))
        throw new Error(
          "Unsupported or incomplete store.json (preserved without rewriting)."
        );
      let defaults = createDefaultSettings(this.paths), next = {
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
      for (let j of Object.values(next.jobs)) {
        if (!isMap(j)) throw Error("Invalid saved job record (preserved without rewriting).");
        j.comfyUrl == null && (j.comfyUrl = next.settings.comfyUrl.replace(/\/+$/, ""), j.comfyEndpointInferred = !0), j.status === "queued" && j.pendingPromptAck === void 0 && j.progress?.label === "\u63D0\u4EA4\u56DE\u6267\u4E0D\u786E\u5B9A\uFF0C\u8BF7\u6309\u672C\u4EFB\u52A1 ID \u6062\u590D\uFF0C\u52FF\u91CD\u590D\u63D0\u4EA4" && (j.pendingPromptAck = !0, j.status = "unresolved");
      }
      this.state = next, this.stamp = stamp, logger.setDebug(this.state.settings.debugLogging);
    } catch (err2) {
      throw new Error(
        `Cannot read shared store; original was not modified: ${err2?.message || err2}`
      );
    }
  }
  syncIfModifiedExternally() {
    try {
      if (!fs4.existsSync(this.paths.storeFile)) return !1;
      if (this.fileStamp() !== this.stamp)
        return this.load(), !0;
    } catch {
    }
    return !1;
  }
  save() {
    if (!this.locked)
      throw new Error("Shared store write without a transaction");
    try {
      ensureRuntimeDirs(this.paths), atomicWriteJson(this.paths.storeFile, this.state);
    } catch (cause) {
      throw this.stamp = "", this.reload(), cause;
    }
    try {
      this.stamp = this.fileStamp();
    } catch {
    }
  }
  getSettings() {
    return structuredClone(this.state.settings);
  }
  getNotificationEpoch() {
    return this.state.notificationEpoch || "pre-0.2.1";
  }
  updateSettings(patch, validate) {
    return this.change(() => {
      let next = {
        ...this.state.settings,
        ...patch,
        extraAllowedDirs: Array.isArray(patch.extraAllowedDirs) ? patch.extraAllowedDirs : this.state.settings.extraAllowedDirs
      };
      return validate?.(next, this.state.settings), next.notifyMode !== this.state.settings.notifyMode && (this.state.notificationEpoch = randomUUID()), this.state.settings = next, logger.setDebug(next.debugLogging), this.save(), { ...next };
    });
  }
  /** A background discovery belongs to the exact settings that started
   * it. Recheck under the writer lock, after reloading peer changes. */
  applyDetectedEndpoint(expected, discoveredUrl) {
    return this.change(() => {
      let current = this.state.settings;
      if (!current.autoDetect || current.comfyUrl !== expected.comfyUrl || current.allowRemote !== expected.allowRemote) return !1;
      let comfyUrl = assertAllowedComfyUrl(discoveredUrl, current.allowRemote);
      return comfyUrl !== current.comfyUrl && (this.state.settings = { ...current, comfyUrl }, this.save()), !0;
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
      new Set(dirs.filter(Boolean).map((d) => path4.resolve(d)))
    );
  }
  // --- Workflows ---
  listWorkflows(requireCurrent = !1) {
    return requireCurrent && this.fileStamp() !== this.stamp && this.reload(!0), Object.values(this.state.workflows).sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt)
    );
  }
  /** Snapshot-only namespace check. No name fallback, I/O, graph read, or mutation. */
  hasExactWorkflowId(exactId) {
    return Object.hasOwn(this.state.workflows, exactId) && this.state.workflows[exactId].id === exactId;
  }
  getWorkflow(idOrName, editable = !1) {
    let present = (workflow) => {
      if (!workflow) return;
      let storedParams = Array.isArray(workflow.params) ? workflow.params : [], params = withRegionCoordinates(workflow.apiPrompt, storedParams), record2 = params === storedParams ? workflow : { ...workflow, params };
      return editable ? structuredClone(record2) : record2;
    };
    if (Object.hasOwn(this.state.workflows, idOrName))
      return present(this.state.workflows[idOrName]);
    let lower = idOrName.trim().toLowerCase(), matches = Object.values(this.state.workflows).filter(
      (w) => w.id.toLowerCase() === lower || w.name.toLowerCase() === lower
    );
    if (matches.length > 1) throw Error("\u5DE5\u4F5C\u6D41\u540D\u79F0\u6709\u591A\u4E2A\u5339\u914D\uFF1B\u8BF7\u4F7F\u7528\u5217\u8868\u4E2D\u51C6\u786E\u7684\u5DE5\u4F5C\u6D41 ID\u3002");
    return present(matches[0]);
  }
  /** Refresh from disk if changed and look up one exact ID, without cloning its graph.
   * Unlike opportunistic background sync, version fences fail closed on a read error. */
  getCurrentWorkflowUpdatedAt(exactId) {
    return this.fileStamp() !== this.stamp && this.reload(!0), Object.hasOwn(this.state.workflows, exactId) ? this.state.workflows[exactId].updatedAt : void 0;
  }
  workflowUpdatedAtFloor() {
    let floor = this.state.workflowUpdatedAtFloor;
    return typeof floor == "number" && Number.isSafeInteger(floor) && floor >= 0 && floor <= MAX_WORKFLOW_TIME ? floor : Object.values(this.state.workflows).reduce((newest, row) => Math.max(newest, workflowTime(row.updatedAt)), 0);
  }
  /** An orphan raw graph or former skill pack is still user data. In
   * particular, deletion intentionally retains authored references on disk.
   * Never assign those references to a new import with the same display name. */
  occupiedWorkflowIds() {
    let occupied = new Set(Object.keys(this.state.workflows).map(variantIdKey));
    for (let file2 of fs4.readdirSync(this.paths.workflowsDir))
      /\.json$/i.test(file2) && occupied.add(variantIdKey(file2.slice(0, -5)));
    for (let name of fs4.readdirSync(this.paths.skillsDir)) occupied.add(variantIdKey(name));
    return occupied;
  }
  resolveUniqueWorkflowId(desiredName, occupied = this.occupiedWorkflowIds()) {
    let base = sanitizeSlug(desiredName, "workflow");
    if (!occupied.has(variantIdKey(base))) return base;
    let idx = 2;
    for (; occupied.has(variantIdKey(`${base}-${idx}`)); ) idx++;
    return `${base}-${idx}`;
  }
  upsertWorkflow(record2, options = {}) {
    return this.change(() => {
      if (!/^[\p{L}\p{N}_-]{1,80}$/u.test(record2.id) || ["__proto__", "constructor", "prototype"].includes(record2.id))
        throw new Error("Invalid workflow identifier");
      let existing = Object.hasOwn(this.state.workflows, record2.id);
      if (options.expectedUpdatedAt !== void 0 && (!existing || this.state.workflows[record2.id].updatedAt !== options.expectedUpdatedAt))
        throw new WorkflowRevisionConflictError(this.state.workflows[record2.id]?.updatedAt);
      let id = record2.id;
      if (!existing || !options.overwrite) {
        let occupied = this.occupiedWorkflowIds();
        if (occupied.has(variantIdKey(id))) {
          if (options.overwrite && !existing)
            throw Error("\u8BE5 ID \u5BF9\u5E94\u672A\u767B\u8BB0\u7684\u5DE5\u4F5C\u6D41\u6587\u4EF6\u3001\u6280\u80FD\u5305\u6216\u540C\u540D\u522B\u540D\uFF1B\u672A\u8986\u76D6\u3002\u8BF7\u5148\u6838\u5BF9\u6587\u4EF6\u6216\u4F7F\u7528\u65B0\u540D\u79F0\u3002");
          id = this.resolveUniqueWorkflowId(id, occupied);
        }
      }
      let prior = this.state.workflows[id], last = Math.max(this.workflowUpdatedAtFloor(), workflowTime(prior?.updatedAt)), writeTime = Math.max(Date.now(), workflowTime(record2.updatedAt), last + 1);
      if (writeTime > MAX_WORKFLOW_TIME)
        throw Error("Cannot assign a newer workflow version; check the shared store's workflow timestamps.");
      let updatedAt = new Date(writeTime).toISOString(), saved = { ...record2, id, updatedAt, skillId: `wf-${id}` };
      options.prepare?.(saved), saved.updatedAt = updatedAt, atomicWriteJson(
        path4.join(this.paths.workflowsDir, `${id}.json`),
        saved.rawWorkflow
      ), this.state.workflows[id] = saved, this.state.workflowUpdatedAtFloor = writeTime;
      try {
        this.save();
      } catch (cause) {
        throw prior ? this.state.workflows[id] = prior : delete this.state.workflows[id], Error(`\u5DE5\u4F5C\u6D41\u7D22\u5F15\u672A\u80FD\u4FDD\u5B58\uFF08ID: ${id}\uFF09\uFF1B\u539F\u59CB\u5DE5\u4F5C\u6D41\u6587\u4EF6\u53EF\u80FD\u5DF2\u5199\u5165\u3002\u8BF7\u5148\u5907\u4EFD\u5E76\u6838\u5BF9\u672C\u673A\u78C1\u76D8\u548C\u8BE5 ID \u7684\u6587\u4EF6\u518D\u7EE7\u7EED\u3002`, { cause });
      }
      return saved;
    });
  }
  /** Publish one reviewed API graph at an explicitly new ID. No import,
   * suffix, replacement, or source metadata/skill authority is granted. */
  createWorkflowIfSourceRevision(candidate, sourceId, expectedSourceUpdatedAt, beforeCommit) {
    let id = candidate.id;
    if (!variantId(id) || variantIdKey(id) === variantIdKey(sourceId))
      throw new WorkflowVariantStoreError("INVALID_DESTINATION", "\u53D8\u4F53\u5FC5\u987B\u4F7F\u7528\u4E0D\u540C\u7684\u6709\u6548\u672C\u673A\u5DE5\u4F5C\u6D41 ID\u3002");
    let dir = this.paths.workflowsDir, file2 = path4.join(dir, `${id}.json`), exists = () => new WorkflowVariantStoreError("DESTINATION_EXISTS", "\u6307\u5B9A\u7684\u5DE5\u4F5C\u6D41 ID\u3001\u539F\u59CB\u6587\u4EF6\u6216\u6280\u80FD\u5305\u5DF2\u5B58\u5728\uFF1B\u672A\u8986\u76D6\u3002"), requireLocalDirectory = (directory, allowMissing = !1) => {
      try {
        if (!fs4.lstatSync(directory).isDirectory())
          throw new WorkflowVariantStoreError("INVALID_DESTINATION", "\u53D8\u4F53\u5FC5\u987B\u4FDD\u5B58\u5230\u5F53\u524D\u5DE5\u4F5C\u5BA4\u7684\u672C\u673A\u5DE5\u4F5C\u6D41\u76EE\u5F55\u3002");
        let real = fs4.realpathSync(directory);
        if (!(process.platform === "win32" ? real.toLowerCase() === directory.toLowerCase() : real === directory))
          throw new WorkflowVariantStoreError("INVALID_DESTINATION", "\u53D8\u4F53\u5FC5\u987B\u4FDD\u5B58\u5230\u5F53\u524D\u5DE5\u4F5C\u5BA4\u7684\u672C\u673A\u5DE5\u4F5C\u6D41\u76EE\u5F55\u3002");
        return !0;
      } catch (cause) {
        if (cause instanceof WorkflowVariantStoreError) throw cause;
        if (allowMissing && cause.code === "ENOENT") return !1;
        throw new WorkflowVariantStoreError("DESTINATION_CHECK_FAILED", "\u65E0\u6CD5\u6838\u5BF9\u672C\u673A\u5DE5\u4F5C\u6D41\u76EE\u5F55\uFF1B\u672A\u4FDD\u5B58\u53D8\u4F53\u3002", { cause });
      }
    }, requireVacant = (directory, basename, allowMissing = !1) => {
      if (requireLocalDirectory(directory, allowMissing))
        try {
          let key = variantIdKey(basename);
          if (fs4.readdirSync(directory).some((e) => variantIdKey(e) === key) || fs4.lstatSync(path4.join(directory, basename), { throwIfNoEntry: !1 })) throw exists();
        } catch (cause) {
          throw cause instanceof WorkflowVariantStoreError ? cause : new WorkflowVariantStoreError("DESTINATION_CHECK_FAILED", "\u65E0\u6CD5\u6838\u5BF9\u6307\u5B9A\u7684\u65B0\u5DE5\u4F5C\u6D41\u6587\u4EF6\u6216\u6280\u80FD\u5305\uFF1B\u672A\u4FDD\u5B58\u53D8\u4F53\u3002", { cause });
        }
    }, checkFiles = () => {
      requireVacant(dir, `${id}.json`), requireVacant(this.paths.skillsDir, id, !0);
    }, publish = () => {
      let source = Object.hasOwn(this.state.workflows, sourceId) ? this.state.workflows[sourceId] : void 0;
      if (!source || source.id !== sourceId || source.updatedAt !== expectedSourceUpdatedAt)
        throw new WorkflowVariantStoreError("SOURCE_CHANGED", "\u539F\u5DE5\u4F5C\u6D41\u5DF2\u88AB\u66F4\u65B0\u6216\u5220\u9664\uFF1B\u8BF7\u91CD\u65B0\u6838\u5BF9\u540E\u518D\u4FDD\u5B58\u53D8\u4F53\u3002");
      if (Object.keys(this.state.workflows).some((key) => variantIdKey(key) === variantIdKey(id)))
        throw exists();
      checkFiles();
      let ms = Math.max(Date.now(), this.workflowUpdatedAtFloor() + 1, workflowTime(source.updatedAt) + 1);
      if (ms > MAX_WORKFLOW_TIME)
        throw new WorkflowVariantStoreError("WRITE_FAILED", "\u65E0\u6CD5\u5206\u914D\u53D8\u4F53\u7248\u672C\uFF1B\u672A\u4FDD\u5B58\u3002");
      let version = new Date(ms).toISOString(), saved = {
        id,
        name: candidate.name,
        category: candidate.category,
        tags: candidate.tags,
        description: candidate.description,
        sourceFormat: "api",
        createdAt: version,
        updatedAt: version,
        verified: !1,
        rawWorkflow: candidate.apiPrompt,
        apiPrompt: candidate.apiPrompt,
        params: candidate.params,
        loadArea: candidate.loadArea
      }, temp = path4.join(dir, `.workflow-variant-${randomUUID()}.tmp`), tempIdentity;
      try {
        try {
          let content = JSON.stringify(saved.rawWorkflow, null, 2), fd2 = fs4.openSync(temp, "wx", 384);
          try {
            tempIdentity = fs4.fstatSync(fd2), fs4.writeFileSync(fd2, content), fs4.fsyncSync(fd2);
          } finally {
            fs4.closeSync(fd2);
          }
        } catch (cause) {
          throw new WorkflowVariantStoreError("WRITE_FAILED", "\u65E0\u6CD5\u51C6\u5907\u53D8\u4F53\u6587\u4EF6\uFF1B\u672A\u6539\u52A8\u539F\u5DE5\u4F5C\u6D41\u3002", { cause });
        }
        checkFiles(), beforeCommit?.();
        try {
          fs4.linkSync(temp, file2);
        } catch (cause) {
          throw cause.code === "EEXIST" ? exists() : new WorkflowVariantStoreError("WRITE_FAILED", "\u65E0\u6CD5\u5B89\u5168\u521B\u5EFA\u53D8\u4F53\u6587\u4EF6\uFF1B\u672A\u6539\u52A8\u539F\u5DE5\u4F5C\u6D41\u3002", { cause });
        }
      } finally {
        if (tempIdentity)
          try {
            let named = fs4.lstatSync(temp);
            named.isFile() && named.ino === tempIdentity.ino && named.dev === tempIdentity.dev && fs4.unlinkSync(temp);
          } catch {
          }
      }
      let previous = this.state, next = { ...previous, workflows: { ...previous.workflows, [id]: saved }, workflowUpdatedAtFloor: ms };
      this.state = next;
      try {
        this.save();
      } catch (cause) {
        throw this.state === next && (this.state = previous), new WorkflowVariantStoreError(
          "WRITE_FAILED",
          "\u53D8\u4F53\u7D22\u5F15\u672A\u80FD\u4FDD\u5B58\u3002\u65B0\u539F\u59CB\u6587\u4EF6\u53EF\u80FD\u5DF2\u7559\u4E0B\uFF1B\u8BF7\u6838\u5BF9\u8BE5 ID\uFF0C\u4E0D\u8981\u8986\u76D6\u3002\u539F\u5DE5\u4F5C\u6D41\u672A\u6539\u52A8\u3002",
          { cause }
        );
      }
      return saved;
    }, published;
    try {
      return this.change(() => published = publish());
    } catch (cause) {
      if (!published) throw cause;
      try {
        if (this.getCurrentWorkflowUpdatedAt(id) === published.updatedAt) return published;
      } catch {
      }
      throw new WorkflowVariantStoreError(
        "WRITE_OUTCOME_UNKNOWN",
        "\u53D8\u4F53\u4FDD\u5B58\u540E\u65E0\u6CD5\u518D\u6B21\u6838\u5BF9\u7D22\u5F15\uFF1B\u8BF7\u68C0\u67E5\u786E\u5207 ID\uFF0C\u4E0D\u8981\u76F4\u63A5\u91CD\u8BD5\u3002",
        { cause }
      );
    }
  }
  deleteWorkflow(id, options = {}) {
    return this.change(() => {
      if (!/^[\p{L}\p{N}_-]{1,80}$/u.test(id)) return !1;
      let existing = Object.hasOwn(this.state.workflows, id) ? this.state.workflows[id] : void 0;
      if (options.expectedUpdatedAt !== void 0 && existing?.updatedAt !== options.expectedUpdatedAt)
        throw new WorkflowRevisionConflictError(existing?.updatedAt);
      if (!existing) return !1;
      let floor = Math.max(this.workflowUpdatedAtFloor(), workflowTime(this.state.workflows[id].updatedAt)), wfFile = path4.join(this.paths.workflowsDir, `${id}.json`), commitIndex = () => {
        delete this.state.workflows[id], this.state.workflowUpdatedAtFloor = floor, this.save();
      }, original = fs4.lstatSync(wfFile, { bigint: !0, throwIfNoEntry: !1 });
      if (!original)
        return commitIndex(), !0;
      if (!original.isFile()) throw Error("\u539F\u59CB\u5DE5\u4F5C\u6D41\u8DEF\u5F84\u5E76\u975E\u666E\u901A\u6587\u4EF6\uFF1B\u672A\u5220\u9664\u3002");
      let recovery = path4.join(this.paths.workflowsDir, `.workflow-delete-${randomUUID()}.bak`), preserveCopy = (from, to) => {
        try {
          fs4.linkSync(from, to);
        } catch (cause) {
          if (!["EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV"].includes(cause.code ?? ""))
            throw cause;
          fs4.copyFileSync(from, to, fs4.constants.COPYFILE_EXCL);
        }
      }, backedUp = !1, removed = !1, keepRecovery = !1;
      try {
        preserveCopy(wfFile, recovery), backedUp = !0;
        let current = fs4.lstatSync(wfFile, { bigint: !0, throwIfNoEntry: !1 });
        if (!current?.isFile() || current.dev !== original.dev || current.ino !== original.ino || current.size !== original.size || current.mtimeNs !== original.mtimeNs)
          throw Error("\u539F\u59CB\u5DE5\u4F5C\u6D41\u6587\u4EF6\u5DF2\u66F4\u6539\uFF1B\u672A\u5220\u9664\u3002");
        fs4.rmSync(wfFile), removed = !0, commitIndex();
      } catch (cause) {
        if (removed)
          try {
            preserveCopy(recovery, wfFile);
          } catch {
            throw keepRecovery = !0, Error(`\u5DE5\u4F5C\u6D41\u7D22\u5F15\u672A\u80FD\u4FDD\u5B58\uFF0C\u4E14\u539F\u8DEF\u5F84\u65E0\u6CD5\u5B89\u5168\u6062\u590D\uFF1B\u539F\u59CB\u6587\u4EF6\u4FDD\u7559\u4E3A ${path4.basename(recovery)}\u3002`, { cause });
          }
        throw cause;
      } finally {
        if (backedUp && !keepRecovery)
          try {
            fs4.rmSync(recovery, { force: !0 });
          } catch {
            logger.warn("store", "Unable to clean up workflow delete recovery file.", { id });
          }
      }
      return !0;
    });
  }
  // --- Jobs ---
  listJobs(filter, requireCurrent = !1) {
    requireCurrent && this.fileStamp() !== this.stamp && this.reload(!0);
    let jobs = Object.values(this.state.jobs).filter((j) => !j.archiveIndexOnly);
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
  /** Admission is insert-only. A peer may have committed the same reservation
   * while this submission was awaiting the catalog, socket or route probe. */
  reserveNewJob(job) {
    this.change(() => {
      if (Object.hasOwn(this.state.jobs, job.id))
        throw Error("Reserved submission already exists. Refusing to issue another prompt.");
      this.state.jobs[job.id] = { ...job, revision: 1 }, this.save(), job.revision = 1;
    });
  }
  saveJob(job, observed) {
    return this.change(() => {
      let current = this.state.jobs[job.id];
      if (observed && (!current || (current.revision ?? 0) !== observed.revision || current.promptId !== observed.promptId || current.comfyUrl !== observed.comfyUrl))
        return !1;
      if (current && ["canceled", "failed", "completed"].includes(current.status))
        return job.notifiedAgent && !current.notifiedAgent && (current.notifiedAgent = !0, this.save()), !1;
      if (current && (current.revision ?? 0) !== (job.revision ?? 0)) {
        if (current.promptId !== job.promptId && current.submissionStatus === "accepted")
          return !1;
        if (current.submissionStatus === "accepted") {
          if (job.pendingPromptAck && job.status === "unresolved" && !job.historySignalAt && current.status !== "unresolved") return !1;
          delete job.pendingPromptAck, delete job.pendingAckSearchStoppedAt, job.submissionStatus = current.submissionStatus, job.submissionIssues = current.submissionIssues;
        }
        if (job.textOutputs = current.textOutputs, job.textRetention = current.textRetention, job.observedMediaNodes = current.observedMediaNodes, job.observedMediaKeys = current.observedMediaKeys, current.historySignalAt && (job.historySignalAt = current.historySignalAt), current.status === "unresolved" && (current.historySignalAt || current.pendingAckSearchStoppedAt))
          return !1;
      }
      return current && !current.pendingPromptAck && job.pendingPromptAck && (delete job.pendingPromptAck, job.promptId = current.promptId), job.revision = (current?.revision ?? 0) + 1, current?.notifiedAgent && (job.notifiedAgent = !0), this.state.jobs[job.id] = job, this.save(), !0;
    });
  }
  /** Serialize a text-state merge with the other runtime writer, using the real prompt identity. */
  updateActiveJobText(observed, merge) {
    return this.change(() => {
      let live = this.state.jobs[observed.id];
      if (!live || live.promptId !== observed.promptId || live.comfyUrl !== observed.comfyUrl || live.studioScope !== observed.studioScope || live.status === "completed" || live.status === "failed" || live.status === "canceled") return;
      let job = { ...live };
      if (merge(job))
        return job.revision = (live.revision ?? 0) + 1, this.state.jobs[job.id] = job, this.save(), job;
    });
  }
  /** Evidence can arrive concurrently with other progress and history writes. */
  recordActiveJobMedia(observed, nodeId, mediaKeys = []) {
    return this.change(() => {
      let live = this.state.jobs[observed.id];
      if (!live || live.promptId !== observed.promptId || live.comfyUrl !== observed.comfyUrl || live.studioScope !== observed.studioScope || live.status === "completed" || live.status === "failed" || live.status === "canceled") return;
      let previous = live.observedMediaNodes ?? [], nodes = previous.length >= 32 || previous.includes(nodeId) ? previous : [...previous, nodeId], keys = live.observedMediaKeys ?? [], retained = new Set(keys);
      for (let key of mediaKeys) {
        if (retained.size >= 32) break;
        retained.add(key);
      }
      if (nodes === previous && retained.size === keys.length) return;
      let job = {
        ...live,
        observedMediaNodes: nodes,
        revision: (live.revision ?? 0) + 1,
        ...retained.size ? { observedMediaKeys: [...retained] } : {}
      };
      return this.state.jobs[job.id] = job, this.save(), job;
    });
  }
  /**
   * Prune old terminal jobs to keep store bounded while retaining recent history & all active jobs.
   */
  pruneOldJobs(keepTerminal = 120) {
    return this.change(() => {
      let terminal = Object.values(this.state.jobs).filter(
        (j) => j.status === "completed" || j.status === "failed" || j.status === "canceled"
      ).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), now = Date.now(), changed = !1;
      for (let old of terminal.filter((j) => !j.archiveIndexOnly).slice(keepTerminal)) {
        if ((old.receiptKeepUntil ?? 0) > now) continue;
        let kept = old.outputs.filter((o) => {
          let a = this.state.assets[o.id];
          return a?.jobId === old.id && a.promptId === old.promptId;
        });
        kept.length ? this.state.jobs[old.id] = {
          ...old,
          archiveIndexOnly: !0,
          outputs: kept,
          promptGraph: void 0,
          paramsUsed: void 0,
          preview: void 0,
          textOutputs: void 0,
          textRetention: archiveJobText(old),
          progress: { label: old.progress.label, percent: old.progress.percent, isDeterminate: old.progress.isDeterminate }
        } : persistBatchTerminal(this.paths.dataDir, old) ? delete this.state.jobs[old.id] : this.state.jobs[old.id] = {
          archiveIndexOnly: !0,
          managedBatchId: old.managedBatchId,
          id: old.id,
          comfyUrl: old.comfyUrl,
          studioScope: old.studioScope,
          promptId: old.promptId,
          clientId: old.clientId,
          workflowName: old.workflowName.slice(0, 160),
          mode: old.mode,
          status: old.status,
          createdAt: old.createdAt,
          completedAt: old.completedAt,
          outputs: [],
          progress: { label: old.status, percent: null, isDeterminate: !1 }
        }, changed = !0;
      }
      for (let j of terminal)
        j.archiveIndexOnly && !j.outputs.length && (j.receiptKeepUntil ?? 0) <= now && persistBatchTerminal(this.paths.dataDir, j) && (delete this.state.jobs[j.id], changed = !0);
      changed && (this.state.pendingWakeups = this.state.pendingWakeups.filter((w) => Object.hasOwn(this.state.jobs, w.jobId)), this.save());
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
      if (options.deleteLocalFile && existing.localPath && isWithinDir(this.paths.outputsDir, existing.localPath) && fs4.existsSync(existing.localPath)) {
        let allowed = assertPathAuthorized(existing.localPath, [
          this.paths.outputsDir
        ]);
        fs4.rmSync(allowed, { force: !0 });
      }
      delete this.state.assets[assetId];
      let owner = this.state.jobs[existing.jobId];
      return owner?.promptId === existing.promptId && (owner.outputs = owner.outputs.filter((o) => o.id !== assetId)), this.save(), !0;
    });
  }
  /** One atomic durable terminal transition including output index + wakeup, shared by all readers. */
  finishJob(job, assets = [], observed, mergeText, mayCommit) {
    return this.change(() => {
      let prev = this.state.jobs[job.id];
      if (!prev || ["completed", "failed", "canceled"].includes(prev.status))
        return prev || job;
      if (prev.promptId !== job.promptId || job.comfyUrl !== void 0 && prev.comfyUrl !== job.comfyUrl || prev.studioScope !== job.studioScope || observed && ((prev.revision ?? 0) !== observed.revision || prev.promptId !== observed.promptId || prev.comfyUrl !== observed.comfyUrl) || mayCommit && !mayCommit(prev)) return prev;
      (mergeText || (prev.revision ?? 0) !== (job.revision ?? 0)) && (job.textOutputs = prev.textOutputs, job.textRetention = prev.textRetention), prev.submissionStatus === "accepted" && (job.submissionStatus = prev.submissionStatus, job.submissionIssues = prev.submissionIssues), job.pendingTerminalOutputs && (job.observedMediaNodes = prev.observedMediaNodes, job.observedMediaKeys = prev.observedMediaKeys), mergeText?.(job), job.revision = (prev.revision ?? 0) + 1, job.notifiedAgent ||= prev.notifiedAgent, this.state.jobs[job.id] = job;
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
  /** Add metadata from an explicitly reconciled terminal history row, never a
   * second terminal transition, notification, or retry. The read may race a
   * peer writer, pruning, or an already completed reconciliation. */
  enrichTerminalJob(observed, outputs, mergeText, mayCommit) {
    return this.change(() => {
      let live = this.state.jobs[observed.id];
      if (!live?.pendingTerminalOutputs || live.archiveIndexOnly || live.status !== "failed" && live.status !== "canceled" || live.status !== observed.status || live.promptId !== observed.promptId || live.comfyUrl !== observed.comfyUrl || live.studioScope !== observed.studioScope || live.conversationId !== observed.conversationId || live.clientId !== observed.clientId || live.createdAt !== observed.createdAt || live.completedAt !== observed.completedAt || live.origin !== observed.origin || !mayCommit(live) || outputs.some((output) => Object.hasOwn(this.state.assets, output.id)) || live.outputs.length) return;
      let job = { ...live, outputs, revision: (live.revision ?? 0) + 1 };
      mergeText(job), delete job.pendingTerminalOutputs, delete job.observedMediaNodes, delete job.observedMediaKeys, this.state.jobs[job.id] = job;
      for (let output of outputs) this.state.assets[output.id] = {
        ...output,
        jobId: job.id,
        promptId: job.promptId,
        studioScope: job.studioScope,
        conversationId: job.conversationId,
        workflowId: job.workflowId,
        workflowName: job.workflowName
      };
      return this.save(), job;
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
  /** A foreground read has delivered these exact terminal outcomes. Commit the
   * flag and remove their reminders together so another writer sees both. */
  acknowledgeJobCompletions(jobs) {
    let finished = jobs.filter((job) => ["completed", "failed", "canceled"].includes(job.status));
    finished.some((job) => !job.notifiedAgent || this.state.pendingWakeups.some((w) => w.jobId === job.id)) && this.change(() => {
      let acknowledged = /* @__PURE__ */ new Map(), changed = !1;
      for (let job of finished) {
        let live = this.getJob(job.id);
        !live || live.status !== job.status || live.promptId !== job.promptId || live.clientId !== job.clientId || live.comfyUrl !== job.comfyUrl || live.studioScope !== job.studioScope || live.conversationId !== job.conversationId || live.createdAt !== job.createdAt || live.completedAt !== job.completedAt || (acknowledged.set(job.id, live), live.notifiedAgent || (live.notifiedAgent = !0, changed = !0));
      }
      let pending = this.state.pendingWakeups.filter((w) => {
        let job = acknowledged.get(w.jobId);
        return !job || w.promptId !== job.promptId || w.conversationId !== job.conversationId || w.status !== job.status;
      });
      (changed || pending.length !== this.state.pendingWakeups.length) && (this.state.pendingWakeups = pending, this.save());
    });
  }
};

// src/merged/directory-policy.ts
import fs5 from "node:fs";
import os2 from "node:os";
import path5 from "node:path";
var directoryFields = { output: "comfyOutputDir", models: "comfyModelsDir", workflows: "comfyWorkflowsDir" }, overlap = (a, b) => isWithinDir(a, b) || isWithinDir(b, a), same = (a, b) => path5.relative(a, b) === "", local = (p) => !!p && path5.isAbsolute(p) && !/^(?:\\\\|\/\/)/.test(p) && !p.split(/[\\/]/).includes("..");
function grantRoot(value, store) {
  if (!local(value)) throw Error("\u9700\u8981\u672C\u673A\u7EDD\u5BF9\u76EE\u5F55\uFF0C\u4E0D\u63A5\u53D7\u7F51\u7EDC\u5171\u4EAB\u6216\u8DEF\u5F84\u8DF3\u8F6C\u3002");
  let abs = path5.resolve(value);
  if (same(abs, path5.parse(abs).root) || isWithinDir(abs, os2.homedir()) || [dataHome(), store.paths.dataDir, path5.join(os2.homedir(), ".gemini"), ...process.env.AGY_COMFY_HOST_CONFIG ? [process.env.AGY_COMFY_HOST_CONFIG] : []].some((p) => overlap(abs, path5.resolve(p))))
    throw Error("\u4E0D\u80FD\u5C06\u4E3B\u76EE\u5F55\u3001\u63D2\u4EF6\u79C1\u6709\u6570\u636E\u3001\u5BBF\u4E3B\u914D\u7F6E\u6216\u5176\u4E0A\u7EA7\u76EE\u5F55\u7528\u4E8E\u6B64\u6388\u6743\u3002");
  let real = fs5.realpathSync(abs);
  if (!same(real, abs) || !fs5.lstatSync(real).isDirectory()) throw Error("\u76EE\u5F55\u5DF2\u6539\u6307\u6216\u4E0D\u662F\u672C\u673A\u666E\u901A\u76EE\u5F55\u3002");
  return real;
}
function configureDirectories(store, entries) {
  let next = {};
  for (let [k, v] of Object.entries(entries)) {
    let key = directoryFields[k];
    next[key] = v === null ? void 0 : grantRoot(v, store);
  }
  store.updateSettings(next, (merged) => {
    let fields = Object.values(directoryFields);
    for (let [i, a] of fields.entries()) for (let b of fields.slice(i + 1))
      if (merged[a] && merged[b] && overlap(merged[a], merged[b]))
        throw Error("\u4E0D\u540C\u7528\u9014\u7684\u6388\u6743\u76EE\u5F55\u4E0D\u80FD\u91CD\u53E0\u3002");
  });
}

// src/merged/node-policy.ts
var import_proper_lockfile3 = __toESM(require_proper_lockfile(), 1);
import { promises as fs7 } from "node:fs";
import path7 from "node:path";

// src/scoped/service/operator.ts
var import_proper_lockfile2 = __toESM(require_proper_lockfile(), 1);
import { promises as fs6 } from "node:fs";
import { randomBytes as randomBytes2, createHash } from "node:crypto";
import path6 from "node:path";
var digest = (v) => createHash("sha256").update(v).digest("hex"), newTicket = () => randomBytes2(24).toString("hex"), validHostId = (s) => typeof s == "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(s), validOperatorNodeClass = (v) => typeof v == "string" && v.trim() === v && /^[\p{L}\p{N}_][\p{L}\p{N}_ .:()/-]{0,159}$/u.test(v) && !["__proto__", "constructor", "prototype"].includes(v);
async function readOperator(dir) {
  let file2 = path6.join(dir, "operator.json"), st = await fs6.lstat(file2).catch((e) => {
    if (e.code !== "ENOENT")
      throw e;
  });
  if (st && (!st.isFile() || st.size > 256 * 1024)) throw Error("\u672C\u673A\u6388\u6743\u8BB0\u5F55\u4E0D\u53EF\u8BFB\u53D6\u3002");
  let record2 = await json(file2, {});
  if (!record2 || typeof record2 != "object" || Array.isArray(record2))
    throw Error("\u672C\u673A\u6388\u6743\u8BB0\u5F55\u683C\u5F0F\u65E0\u6548\u3002");
  let p = record2;
  if ([
    "conversation",
    "outputDirectory",
    "modelsDirectory",
    "workflowsDirectory",
    "ticketHash",
    "projectId",
    "workspaceDigest",
    "bindingId"
  ].some((k) => p[k] !== void 0 && typeof p[k] != "string") || p.binding !== void 0 && p.binding !== "new-session" && p.binding !== "existing-session" || p.ticketExpiry !== void 0 && !Number.isFinite(p.ticketExpiry) || p.trustedClasses !== void 0 && (!Array.isArray(p.trustedClasses) || p.trustedClasses.some((v) => typeof v != "string")))
    throw Error("\u672C\u673A\u6388\u6743\u8BB0\u5F55\u683C\u5F0F\u65E0\u6548\u3002");
  return p;
}
async function withOperatorLock(dir, action) {
  let release = await import_proper_lockfile2.default.lock(dir, {
    lockfilePath: path6.join(dir, "operator.lock"),
    retries: { retries: 4, minTimeout: 20, maxTimeout: 80 },
    stale: 5e3
  });
  try {
    return await action();
  } finally {
    await release();
  }
}
async function withOperator(k, action) {
  let dir = path6.join(dataHome(), "studios", keyOf(k));
  if (!(await fs6.stat(path6.join(dir, "state.json"))).isFile()) throw Error("\u5DE5\u4F5C\u5BA4\u4E0D\u5B58\u5728");
  return withOperatorLock(dir, async () => {
    let o = await readOperator(dir), result = await action(o);
    return await atomic(path6.join(dir, "operator.json"), o), result;
  });
}

// src/scoped/library/graph.ts
var MAX_GRAPH_BYTES = 1024 * 1024;
var record = (v) => v !== null && typeof v == "object" && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)), LOCAL_NODE_CLASSES = /* @__PURE__ */ new Set([...textNodes, ...`
CheckpointLoader CheckpointLoaderSimple unCLIPCheckpointLoader VAELoader UNETLoader CLIPLoader DualCLIPLoader TripleCLIPLoader QuadrupleCLIPLoader CLIPVisionLoader CLIPVisionEncode AudioEncoderLoader
LoraLoader LoraLoaderModelOnly UpscaleModelLoader LatentUpscaleModelLoader ImageUpscaleWithModel HypernetworkLoader PhotoMakerLoader CLIPSetLastLayer
PrimitiveInt PrimitiveFloat PrimitiveString PrimitiveStringMultiline PrimitiveBoolean
FluxGuidance
ConditioningCombine ConditioningConcat ConditioningAverage ConditioningZeroOut ConditioningSetArea ConditioningSetAreaPercentage ConditioningSetMask ConditioningSetTimestepRange ConditioningSetProperties InstructPixToPixConditioning SD_4XUpscale_Conditioning LTXVConditioning
KSampler KSamplerAdvanced EmptyLatentImage EmptySD3LatentImage EmptyFlux2LatentImage EmptyHunyuanLatentVideo EmptyHunyuanLatentVideo15 EmptyLTXVLatentVideo EmptyMochiLatentVideo EmptyWanLatentVideo
ModelSamplingDiscrete ModelSamplingSD3 ModelSamplingFlux ModelSamplingAuraFlow ModelSamplingContinuousEDM ModelSamplingContinuousV
VAEEncode VAEEncodeTiled VAEEncodeForInpaint VAEDecode VAEDecodeTiled InpaintModelConditioning
ImageScale ImageScaleBy ImageScaleToTotalPixels ImageCrop ImageBatch ImageFromBatch ImagePadForOutpaint ImageCompositeMasked ImageInvert ImageBlur ImageSharpen ImageQuantize EmptyImage GetImageSize
SolidMask FeatherMask InvertMask GrowMask CropMask ThresholdMask MaskComposite MaskToImage ImageToMask LatentCompositeMasked SetLatentNoiseMask
LatentUpscale LatentUpscaleBy LatentAdd LatentSubtract LatentMultiply LatentInterpolate LatentCut LatentBlend RepeatLatentBatch LatentFromBatch LatentComposite LatentCrop
LoadImage LoadImageMask PreviewImage PreviewAny SaveImage SaveAnimatedWEBP SaveAnimatedPNG ControlNetLoader DiffControlNetLoader ControlNetApply ControlNetApplyAdvanced
StyleModelLoader StyleModelApply GLIGENLoader GLIGENTextBoxApply DifferentialDiffusion PerturbedAttentionGuidance
RandomNoise DisableNoise KSamplerSelect BasicScheduler Flux2Scheduler LTXVScheduler BasicGuider CFGGuider DualCFGGuider PerpNegGuider SamplerCustom SamplerCustomAdvanced
SamplerDPMPP_2M_SDE SamplerDPMPP_SDE SamplerDPMPP_3M_SDE SamplerDPMAdaptative SamplerER_SDE SamplerEulerAncestral SamplerEulerAncestralCFGPP SamplerLCMUpscale SamplerLMS SamplerLCMS
SplitSigmas SplitSigmasDenoise SamplingPercentToSigma FlipSigmas KarrasScheduler ExponentialScheduler PolyexponentialScheduler VPScheduler LaplaceScheduler AlignYourStepsScheduler GITScheduler BetaSamplingScheduler SDTurboScheduler
WanImageToVideo WanFirstLastFrameToVideo WanVaceToVideo Wan22ImageToVideoLatent WanCameraImageToVideo WanPhantomSubjectToVideo
LoadVideo CreateVideo SaveVideo SaveWEBM GetVideoComponents LoadAudio PreviewAudio SaveAudio SaveAudioAdvanced SaveAudioMP3 SaveAudioOpus EmptyAudio
VAEDecodeAudio VAEEncodeAudio EmptyLatentAudio ConditioningStableAudioSeconds
`.trim().split(/\s+/)]);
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
  frame_rate: [1e-3, 240, 0],
  length: [1, 4096, 1],
  start_at_step: [0, 1e4, 1],
  end_at_step: [0, 1e4, 1],
  strength_model: [-100, 100, 0],
  strength_clip: [-100, 100, 0],
  strength: [-100, 100, 0],
  max_shift: [0, 100, 0],
  base_shift: [0, 100, 0],
  shift: [0, 100, 0],
  scale_by: [0.01, 16, 0],
  tile_size: [64, 4096, 1],
  overlap: [0, 1024, 1],
  crf: [0, 63, 0],
  duration: [0.01, 600, 0],
  seconds: [0.01, 600, 0],
  sample_rate: [1e3, 192e3, 1],
  channels: [1, 2, 1]
};

// src/merged/node-policy.ts
var policyFile = () => path7.join(dataHome(), "operator", "native-local-nodes-v1.json");
async function readGrants() {
  let f = policyFile();
  try {
    let st = await fs7.lstat(f);
    if (!st.isFile() || st.size > 256 * 1024 || path7.relative(path7.resolve(f), await fs7.realpath(f)) !== "")
      throw Error("\u672C\u673A\u8282\u70B9\u6388\u6743\u6587\u4EF6\u4E0D\u53EF\u8BFB\u53D6\u3002");
    let p = JSON.parse(await fs7.readFile(f, "utf8"));
    if (p?.version !== 1 || !record(p.endpoints) || Object.entries(p.endpoints).some(
      ([e, n]) => !isLoopbackUrl(e) || !Array.isArray(n) || n.length > 1024 || n.some((x) => !validOperatorNodeClass(x))
    ))
      throw Error("\u8282\u70B9\u6388\u6743\u6587\u4EF6\u683C\u5F0F\u65E0\u6548\uFF0C\u8BF7\u5728\u672C\u673A\u4FEE\u590D\u3002");
    return p;
  } catch (e) {
    if (e.code === "ENOENT")
      return { version: 1, endpoints: {} };
    throw e;
  }
}
async function listNativeNodeGrants(endpoint = "http://127.0.0.1:8188") {
  let base = assertAllowedComfyUrl(endpoint, !1), p = await readGrants();
  return { endpoint: base, trustedNodes: p.endpoints[base] ?? [] };
}
async function setNativeNodeTrust(className, trusted, endpoint = "http://127.0.0.1:8188") {
  return { endpoint: (await setNativeNodeTrusts([className], trusted, endpoint)).endpoint, className, trusted };
}
async function setNativeNodeTrusts(classNames, trusted, endpoint = "http://127.0.0.1:8188") {
  if (!classNames.length) throw Error("\u8BF7\u63D0\u4F9B\u81F3\u5C11\u4E00\u4E2A\u7CBE\u786E\u7684\u8282\u70B9\u7C7B\u540D\u3002");
  for (let className of classNames)
    if (!validOperatorNodeClass(className))
      throw Error("\u9700\u8981\u7CBE\u786E\u3001\u6709\u6548\u7684\u8282\u70B9\u7C7B\u540D\uFF0C\u4E0D\u80FD\u4F7F\u7528\u901A\u914D\u7B26\u3002");
  let base = assertAllowedComfyUrl(endpoint, !1), f = policyFile(), dir = path7.dirname(f);
  if (await fs7.mkdir(dir, { recursive: !0, mode: 448 }), path7.relative(path7.resolve(dir), await fs7.realpath(dir)) !== "")
    throw Error("\u8282\u70B9\u6388\u6743\u76EE\u5F55\u5DF2\u6539\u6307\u3002");
  let unlock = await import_proper_lockfile3.default.lock(dir, {
    lockfilePath: path7.join(dir, "native-local-nodes.lock"),
    retries: { retries: 8, minTimeout: 20, maxTimeout: 80 },
    stale: 5e3
  });
  try {
    let p = await readGrants(), list = new Set(p.endpoints[base] ?? []);
    for (let className of classNames)
      trusted ? list.add(className) : list.delete(className);
    if (list.size > 1024) throw Error("\u8BBE\u5907\u8282\u70B9\u6388\u6743\u6570\u91CF\u8D85\u9650\u3002");
    return list.size ? p.endpoints[base] = [...list].sort() : delete p.endpoints[base], await atomic(f, p), { endpoint: base, classNames: [...new Set(classNames)], trusted };
  } finally {
    await unlock();
  }
}

// src/scoped/configure.ts
import { promises as fs13 } from "node:fs";
import path13 from "node:path";

// src/scoped/service/classic-route.ts
import { promises as fs8 } from "node:fs";
import path8 from "node:path";
var import_proper_lockfile4 = __toESM(require_proper_lockfile(), 1);
var file = () => path8.join(dataHome(), "operator", "shared-notification-route.json");
async function locked(op) {
  let dir = path8.dirname(file());
  await fs8.mkdir(dir, { recursive: !0, mode: 448 });
  let release = await import_proper_lockfile4.default.lock(dir, {
    lockfilePath: path8.join(dir, "native-route.lock"),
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

// src/config/updater.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import fs12 from "node:fs";
import { createHash as createHash4 } from "node:crypto";
import os3 from "node:os";
import path12 from "node:path";
import { fileURLToPath } from "node:url";

// node_modules/fflate/esm/index.mjs
import { createRequire } from "module";
var require2 = createRequire("/"), _a, Worker, isMarkedAsUntransferable;
try {
  _a = require2("worker_threads"), Worker = _a.Worker, isMarkedAsUntransferable = _a.isMarkedAsUntransferable;
} catch {
}
var u8 = Uint8Array, u16 = Uint16Array, i32 = Int32Array, fleb = new u8([
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  1,
  1,
  1,
  1,
  2,
  2,
  2,
  2,
  3,
  3,
  3,
  3,
  4,
  4,
  4,
  4,
  5,
  5,
  5,
  5,
  0,
  /* unused */
  0,
  0,
  /* impossible */
  0
]), fdeb = new u8([
  0,
  0,
  0,
  0,
  1,
  1,
  2,
  2,
  3,
  3,
  4,
  4,
  5,
  5,
  6,
  6,
  7,
  7,
  8,
  8,
  9,
  9,
  10,
  10,
  11,
  11,
  12,
  12,
  13,
  13,
  /* unused */
  0,
  0
]), clim = new u8([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]), freb = function(eb, start) {
  for (var b = new u16(31), i = 0; i < 31; ++i)
    b[i] = start += 1 << eb[i - 1];
  for (var r = new i32(b[30]), i = 1; i < 30; ++i)
    for (var j = b[i]; j < b[i + 1]; ++j)
      r[j] = j - b[i] << 5 | i;
  return { b, r };
}, _a = freb(fleb, 2), fl = _a.b, revfl = _a.r;
fl[28] = 258, revfl[258] = 28;
var _b = freb(fdeb, 0), fd = _b.b, revfd = _b.r, rev = new u16(32768);
for (i = 0; i < 32768; ++i)
  x = (i & 43690) >> 1 | (i & 21845) << 1, x = (x & 52428) >> 2 | (x & 13107) << 2, x = (x & 61680) >> 4 | (x & 3855) << 4, rev[i] = ((x & 65280) >> 8 | (x & 255) << 8) >> 1;
var x, i, hMap = (function(cd, mb, r) {
  for (var s = cd.length, i = 0, l = new u16(mb); i < s; ++i)
    cd[i] && ++l[cd[i] - 1];
  var le = new u16(mb);
  for (i = 1; i < mb; ++i)
    le[i] = le[i - 1] + l[i - 1] << 1;
  var co;
  if (r) {
    co = new u16(1 << mb);
    var rvb = 15 - mb;
    for (i = 0; i < s; ++i)
      if (cd[i])
        for (var sv = i << 4 | cd[i], r_1 = mb - cd[i], v = le[cd[i] - 1]++ << r_1, m = v | (1 << r_1) - 1; v <= m; ++v)
          co[rev[v] >> rvb] = sv;
  } else
    for (co = new u16(s), i = 0; i < s; ++i)
      cd[i] && (co[i] = rev[le[cd[i] - 1]++] >> 15 - cd[i]);
  return co;
}), flt = new u8(288);
for (i = 0; i < 144; ++i)
  flt[i] = 8;
var i;
for (i = 144; i < 256; ++i)
  flt[i] = 9;
var i;
for (i = 256; i < 280; ++i)
  flt[i] = 7;
var i;
for (i = 280; i < 288; ++i)
  flt[i] = 8;
var i, fdt = new u8(32);
for (i = 0; i < 32; ++i)
  fdt[i] = 5;
var i;
var flrm = /* @__PURE__ */ hMap(flt, 9, 1);
var fdrm = /* @__PURE__ */ hMap(fdt, 5, 1), max = function(a) {
  for (var m = a[0], i = 1; i < a.length; ++i)
    a[i] > m && (m = a[i]);
  return m;
}, bits = function(d, p, m) {
  var o = p / 8 | 0;
  return (d[o] | d[o + 1] << 8) >> (p & 7) & m;
}, bits16 = function(d, p) {
  var o = p / 8 | 0;
  return (d[o] | d[o + 1] << 8 | d[o + 2] << 16) >> (p & 7);
}, shft = function(p) {
  return (p + 7) / 8 | 0;
}, slc = function(v, s, e) {
  return (s == null || s < 0) && (s = 0), (e == null || e > v.length) && (e = v.length), new u8(v.subarray(s, e));
};
var ec = [
  "unexpected EOF",
  "invalid block type",
  "invalid length/literal",
  "invalid distance",
  "stream finished",
  "no stream handler",
  ,
  // determined by compression function
  "no callback",
  "invalid UTF-8 data",
  "invalid extra field",
  "date not in range 1980-2099",
  "filename too long",
  "stream finishing",
  "invalid zip data",
  // determined by unknown compression method
  "comment too long"
], err = function(ind, msg, nt) {
  var e = new Error(msg || ec[ind]);
  if (e.code = ind, Error.captureStackTrace && Error.captureStackTrace(e, err), !nt)
    throw e;
  return e;
}, inflt = function(dat, st, buf, dict) {
  var sl = dat.length, dl = dict ? dict.length : 0, tbts = sl * 8, noBuf = !buf, fst = st.i, resize = noBuf || fst != 2, final = st.f || 0, pos = st.p || 0, bt = st.b || 0, lm = st.l, dm = st.d, lbt = st.m, dbt = st.n;
  if (!sl || final && !lm)
    return noBuf ? new u8(0) : buf.subarray(0, st.b || 0);
  noBuf && (buf = new u8(sl * 3));
  var cbuf = function(l2) {
    var bl = buf.length;
    if (l2 > bl) {
      var nbuf = new u8(Math.max(bl * 2, l2));
      nbuf.set(buf), buf = nbuf;
    }
  };
  do {
    if (!lm) {
      final = bits(dat, pos, 1);
      var type = bits(dat, pos + 1, 3);
      if (pos += 3, type)
        if (type == 1)
          lm = flrm, dm = fdrm, lbt = 9, dbt = 5;
        else if (type == 2) {
          var hLit = bits(dat, pos, 31) + 257, hcLen = bits(dat, pos + 10, 15) + 4, tl = hLit + bits(dat, pos + 5, 31) + 1;
          pos += 14;
          for (var ldt = new u8(tl), clt = new u8(19), i = 0; i < hcLen; ++i)
            clt[clim[i]] = bits(dat, pos + i * 3, 7);
          pos += hcLen * 3;
          for (var clb = max(clt), clbmsk = (1 << clb) - 1, clm = hMap(clt, clb, 1), i = 0; i < tl; ) {
            var r = clm[bits(dat, pos, clbmsk)];
            pos += r & 15;
            var s = r >> 4;
            if (s < 16)
              ldt[i++] = s;
            else {
              var c = 0, n = 0;
              for (s == 16 ? (n = 3 + bits(dat, pos, 3), pos += 2, c = ldt[i - 1]) : s == 17 ? (n = 3 + bits(dat, pos, 7), pos += 3) : s == 18 && (n = 11 + bits(dat, pos, 127), pos += 7); n--; )
                ldt[i++] = c;
            }
          }
          var lt = ldt.subarray(0, hLit), dt = ldt.subarray(hLit);
          lbt = max(lt), dbt = max(dt), lm = hMap(lt, lbt, 1), dm = hMap(dt, dbt, 1);
        } else
          err(1);
      else {
        var s = shft(pos) + 4, l = dat[s - 4] | dat[s - 3] << 8, t = s + l;
        if (t > sl) {
          fst && err(0);
          break;
        }
        resize && cbuf(bt + l), buf.set(dat.subarray(s, Math.min(t, s + buf.length - bt)), bt), st.b = bt += l, st.p = pos = t * 8, st.f = final;
        continue;
      }
      if (pos > tbts) {
        fst && err(0);
        break;
      }
    }
    resize && cbuf(bt + 131072);
    for (var lms = (1 << lbt) - 1, dms = (1 << dbt) - 1, lpos = pos; ; lpos = pos) {
      var c = lm[bits16(dat, pos) & lms], sym = c >> 4;
      if (pos += c & 15, pos > tbts) {
        fst && err(0);
        break;
      }
      if (c || err(2), sym < 256)
        buf[bt++] = sym;
      else if (sym == 256) {
        lpos = pos, lm = null;
        break;
      } else {
        var add = sym - 254;
        if (sym > 264) {
          var i = sym - 257, b = fleb[i];
          add = bits(dat, pos, (1 << b) - 1) + fl[i], pos += b;
        }
        var d = dm[bits16(dat, pos) & dms], dsym = d >> 4;
        d || err(3), pos += d & 15;
        var dt = fd[dsym];
        if (dsym > 3) {
          var b = fdeb[dsym];
          dt += bits16(dat, pos) & (1 << b) - 1, pos += b;
        }
        if (pos > tbts) {
          fst && err(0);
          break;
        }
        resize && cbuf(bt + 131072);
        var end = bt + add;
        if (bt < dt) {
          var shift = dl - dt, dend = Math.min(dt, end);
          for (shift + bt < 0 && err(3); bt < dend; ++bt)
            buf[bt] = dict[shift + bt];
        }
        for (; bt < end; ++bt)
          buf[bt] = buf[bt - dt];
      }
    }
    st.l = lm, st.p = lpos, st.b = bt, st.f = final, lm && (final = 1, st.m = lbt, st.d = dm, st.n = dbt);
  } while (!final && (resize || bt < buf.length));
  return bt != buf.length && noBuf ? slc(buf, 0, bt) : buf.subarray(0, bt);
};
var et = /* @__PURE__ */ new u8(0);
var b2 = function(d, b) {
  return d[b] | d[b + 1] << 8;
}, b4 = function(d, b) {
  return (d[b] | d[b + 1] << 8 | d[b + 2] << 16 | d[b + 3] << 24) >>> 0;
}, b8 = function(d, b) {
  return b4(d, b) + b4(d, b + 4) * 4294967296;
};
function inflateSync(data, opts) {
  return inflt(data, { i: 2 }, opts && opts.out, opts && opts.dictionary);
}
var td = typeof TextDecoder < "u" && /* @__PURE__ */ new TextDecoder(), tds = 0;
try {
  td.decode(et, { stream: !0 }), tds = 1;
} catch {
}
var dutf8 = function(d) {
  for (var r = "", i = 0; ; ) {
    var c = d[i++], eb = (c > 127) + (c > 223) + (c > 239);
    if (i + eb > d.length)
      return { s: r, r: slc(d, i - 1) };
    eb ? eb == 3 ? (c = ((c & 15) << 18 | (d[i++] & 63) << 12 | (d[i++] & 63) << 6 | d[i++] & 63) - 65536, r += String.fromCharCode(55296 | c >> 10, 56320 | c & 1023)) : eb & 1 ? r += String.fromCharCode((c & 31) << 6 | d[i++] & 63) : r += String.fromCharCode((c & 15) << 12 | (d[i++] & 63) << 6 | d[i++] & 63) : r += String.fromCharCode(c);
  }
};
function strFromU8(dat, latin1) {
  if (latin1) {
    for (var r = "", i = 0; i < dat.length; i += 16384)
      r += String.fromCharCode.apply(null, dat.subarray(i, i + 16384));
    return r;
  } else {
    if (td)
      return td.decode(dat);
    var _a2 = dutf8(dat), s = _a2.s, r = _a2.r;
    return r.length && err(8), s;
  }
}
var slzh = function(d, b) {
  return b + 30 + b2(d, b + 26) + b2(d, b + 28);
}, dzs = function(d, u, c) {
  return u ? strFromU8(d) : c ? c(d) : strFromU8(d, !0);
}, rzd = function(e) {
  return new Date((e >> 25) + 1980, (e >> 21 & 15) - 1, e >> 16 & 31, e >> 11 & 31, e >> 5 & 63, (e & 31) << 1);
}, zh = function(d, b, c) {
  var fnl = b2(d, b + 28), efl = b2(d, b + 30), fn = dzs(d.subarray(b + 46, b + 46 + fnl), b2(d, b + 8) & 2048, c), es = b + 46 + fnl, _a2 = z64hs(d, es, efl, b4(d, b + 20), b4(d, b + 24), b4(d, b + 42)), sc = _a2[0], su = _a2[1], off = _a2[2];
  return [b2(d, b + 10), rzd(b4(d, b + 12)), sc, su, fn, es + efl + b2(d, b + 32), b4(d, b + 38), off];
}, z64hs = function(d, b, l, sc, su, off) {
  var nsc = sc == 4294967295, nsu = su == 4294967295, noff = off == 4294967295, e = b + l, nf = nsc + nsu + noff;
  if (nf) {
    for (; b + 4 < e; b += 4 + b2(d, b + 2))
      if (b2(d, b) == 1)
        return [
          nsc ? b8(d, b + 4 + 8 * nsu) : sc,
          nsu ? b8(d, b + 4) : su,
          noff ? b8(d, b + 4 + 8 * (nsu + nsc)) : off,
          1
        ];
  }
  return [sc, su, off, 0];
};
function unzipSync(data, opts) {
  for (var files = /* @__PURE__ */ Object.create(null), l = data.length, e = l - 22; b4(data, e) != 101010256; --e)
    (e < 0 || l - e > 65558) && err(13);
  var c = b2(data, e + 8), o = b4(data, e + 16);
  if (b4(data, e - 20) == 117853008) {
    var ze = b8(data, e - 12);
    b4(data, ze) == 101075792 && (c = b4(data, ze + 32), o = b8(data, ze + 48));
  }
  if (!c)
    return files;
  for (var fltr = opts && opts.filter, fnd = opts && opts.filenameDecoder, i = 0; i < c; ++i) {
    var _a2 = zh(data, o, fnd), c_1 = _a2[0], mtm = _a2[1], sc = _a2[2], su = _a2[3], fn = _a2[4], no = _a2[5], ea = _a2[6], off = _a2[7], b = slzh(data, off);
    o = no, (o > l || b + sc > l || c_1 == 8 && su > sc * 1032) && err(13), (!fltr || fltr({
      name: fn,
      compression: c_1,
      mtime: mtm,
      attrs: ea,
      size: sc,
      originalSize: su
    })) && (c_1 ? c_1 == 8 ? files[fn] = inflateSync(data.subarray(b, b + sc), { out: new u8(su) }) : err(14, "unknown compression type " + c_1) : files[fn] = slc(data, b, b + sc));
  }
  return files;
}

// scripts/windows/release-paths.mjs
var deviceName = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i;
function assertReleasePath(name) {
  if (typeof name != "string" || Buffer.byteLength(name) > 2048)
    throw Error("Non-portable release path: invalid name length");
  let parts = name.split("/");
  if (parts.length > 64 || parts.some((part) => !part || Buffer.byteLength(part) > 255 || part === "." || part === ".." || /[<>:"\\|?*\u0000-\u001f\u007f]/u.test(part) || /[ .]$/.test(part) || deviceName.test(part.split(".", 1)[0].trimEnd())))
    throw Error("Non-portable release path: " + JSON.stringify(name));
}
function releasePathRegistry() {
  let seen = /* @__PURE__ */ new Map();
  return (name, kind = "file") => {
    assertReleasePath(name);
    let parts = name.split("/");
    for (let i = 1; i <= parts.length; i++) {
      let spelling = parts.slice(0, i).join("/"), key = spelling.normalize("NFC").toUpperCase(), entryKind = i === parts.length ? kind : "directory", prior = seen.get(key);
      if (prior && (prior.spelling !== spelling || prior.kind !== entryKind))
        throw Error("Conflicting release paths: " + JSON.stringify(prior.spelling) + " and " + JSON.stringify(name));
      prior || seen.set(key, { spelling, kind: entryKind });
    }
  };
}
function parseReleaseChecksums(text) {
  let entries = /* @__PURE__ */ new Map(), register = releasePathRegistry();
  register("SHA256SUMS.txt");
  for (let row of text.split(/\r?\n/)) {
    if (!row) continue;
    let match = /^([a-f0-9]{64})  (.+)$/.exec(row);
    if (!match || match[2] === "SHA256SUMS.txt" || entries.has(match[2]))
      throw Error("Invalid or duplicate release checksum entry.");
    register(match[2]), entries.set(match[2], match[1]);
  }
  return entries;
}

// src/config/updater.ts
var import_proper_lockfile5 = __toESM(require_proper_lockfile(), 1);

// scripts/git-checkout-env.mjs
import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
var selectors = /* @__PURE__ */ new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE"
]);
function checkoutEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !selectors.has(key.toUpperCase())));
}
function assertCheckoutRoot(root, reported) {
  if (reported) {
    let a = statSync(root, { bigint: !0 }), b = statSync(reported, { bigint: !0 });
    if (a.isDirectory() && b.isDirectory()) {
      if (a.dev !== 0n && a.ino !== 0n && b.dev !== 0n && b.ino !== 0n) {
        if (a.dev === b.dev && a.ino === b.ino) return;
      } else if (realpathSync.native(root) === realpathSync.native(reported))
        return;
    }
  }
  throw Error("Cannot confirm Git checkout root; plugin and Git worktree are different directories.");
}
var limitedIndexAdvice = "Git \u7D22\u5F15\u542B assume-unchanged \u6216 skip-worktree \u9879\uFF08\u53EF\u80FD\u662F\u7A00\u758F\u68C0\u51FA\uFF09\uFF0C\u65E0\u6CD5\u786E\u8BA4\u6240\u6709\u672C\u5730\u6587\u4EF6\u3002\u8BF7\u4FDD\u7559\u6B64\u76EE\u5F55\uFF0C\u4F7F\u7528\u5B8C\u6574\u7684\u666E\u901A\u68C0\u51FA\u66F4\u65B0\u6216\u6253\u5305\u3002";
function limitedCheckoutIndex(root) {
  return execFileSync("git", ["-C", root, "ls-files", "-v", "-z"], {
    env: checkoutEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5e3
  }).split("\0").some((row) => /^[a-zS] /.test(row));
}

// src/config/bundle-update.ts
import fs9 from "node:fs";
import { randomUUID as randomUUID2 } from "node:crypto";
import path9 from "node:path";
var BUNDLE_TRANSACTION_DIR = ".agy-comfyui-bundle-transaction-v1", TXN = BUNDLE_TRANSACTION_DIR, marker = "agy-comfyui:bundle-swap:1", stat = (file2) => fs9.lstatSync(file2, { throwIfNoEntry: !1 });
function recoverBundleSwap(root, allowed) {
  let dir = path9.join(root, TXN), ds = stat(dir);
  if (!ds) return;
  if (!ds.isDirectory()) throw Error("\u53D1\u73B0\u65E0\u6CD5\u8BC6\u522B\u7684\u66F4\u65B0\u6062\u590D\u76EE\u5F55\uFF0C\u672A\u6539\u52A8\uFF1A" + dir);
  let file2 = path9.join(dir, "journal.json"), js = stat(file2);
  if (!js?.isFile() || js.size > 65536) throw Error("\u53D1\u73B0\u65E0\u6CD5\u8BC6\u522B\u7684\u66F4\u65B0\u6062\u590D\u76EE\u5F55\uFF0C\u672A\u6539\u52A8\uFF1A" + dir);
  let j = JSON.parse(fs9.readFileSync(file2, "utf8"));
  if (!j || j.marker !== marker || typeof j.committed != "boolean" || !Array.isArray(j.rows) || j.rows.length > allowed.size || new Set(j.rows.map((r) => r?.name)).size !== j.rows.length || j.rows.some((r) => !r || !allowed.has(r.name) || path9.basename(r.name) !== r.name || typeof r.existed != "boolean"))
    throw Error("\u65E0\u6CD5\u786E\u8BA4\u672C\u6B21\u66F4\u65B0\u8BB0\u5F55\uFF0C\u672A\u6539\u52A8\uFF1A" + dir);
  for (let n of ["old", "new"]) if (!stat(path9.join(dir, n))?.isDirectory()) throw Error("\u66F4\u65B0\u6062\u590D\u76EE\u5F55\u5F02\u5E38\uFF1A" + dir);
  if (!j.committed) {
    let plan = [...j.rows].reverse().map((row) => {
      let to = path9.join(root, row.name), old = path9.join(dir, "old", row.name), next = path9.join(dir, "new", row.name), [present, original, staged] = [to, old, next].map(stat), regular = [present, original, staged].every((s) => !s || s.isFile() || s.isDirectory()), valid = row.existed ? original ? !!present != !!staged : !!(present && staged) : !original && !!present != !!staged;
      if (!regular || !valid) throw Error("\u66F4\u65B0\u6062\u590D\u5185\u5BB9\u7F3A\u5931\u6216\u6709\u5E76\u53D1\u4FEE\u6539\uFF0C\u5DF2\u4FDD\u7559\u5907\u4EFD\u4E0E\u8BB0\u5F55\uFF0C\u8BF7\u624B\u52A8\u6838\u5BF9\uFF1A" + row.name + " \xB7 " + dir);
      return { to, old, next, present, original, existed: row.existed };
    });
    for (let { to, old, next, present, original, existed } of plan)
      original ? (present && fs9.renameSync(to, next), fs9.renameSync(old, to)) : !existed && present && fs9.renameSync(to, next);
  }
  let detached = path9.join(root, ".agy-comfyui-finished-" + randomUUID2());
  fs9.renameSync(dir, detached);
  try {
    fs9.rmSync(detached, { recursive: !0, force: !0 });
  } catch {
  }
}
function swapBundleEntries(root, stage, allowed, selected) {
  recoverBundleSwap(root, allowed);
  let rows = selected.filter((name) => allowed.has(name) && stat(path9.join(stage, name))).map((name) => {
    let s = stat(path9.join(root, name));
    if (s && !s.isFile() && !s.isDirectory()) throw Error("\u66F4\u65B0\u76EE\u6807\u4E0D\u662F\u666E\u901A\u6587\u4EF6\u6216\u76EE\u5F55\uFF1A" + name);
    return { name, existed: !!s };
  }), prep = fs9.mkdtempSync(path9.join(root, ".agy-comfyui-preparing-")), active = path9.join(root, TXN), activating = !1;
  try {
    fs9.mkdirSync(path9.join(prep, "old")), fs9.mkdirSync(path9.join(prep, "new"));
    for (let { name } of rows) fs9.cpSync(path9.join(stage, name), path9.join(prep, "new", name), { recursive: !0, errorOnExist: !0, force: !1 });
    atomicWriteJson(path9.join(prep, "journal.json"), { marker, committed: !1, rows }), fs9.renameSync(prep, active), activating = !0;
    for (let { name, existed } of rows) {
      let dest = path9.join(root, name);
      if (existed) fs9.renameSync(dest, path9.join(active, "old", name));
      else if (stat(dest)) throw Error("\u66F4\u65B0\u671F\u95F4\u76EE\u6807\u53D1\u751F\u53D8\u5316\uFF1A" + name);
      fs9.renameSync(path9.join(active, "new", name), dest);
    }
    atomicWriteJson(path9.join(active, "journal.json"), { marker, committed: !0, rows }), recoverBundleSwap(root, allowed);
  } catch (cause) {
    if (activating)
      try {
        recoverBundleSwap(root, allowed);
      } catch (recovery) {
        throw new Error("\u66F4\u65B0\u6062\u590D\u672A\u5B8C\u6210\uFF1B\u5DF2\u4FDD\u7559\u5907\u4EFD\u4E0E\u8BB0\u5F55\uFF1A" + active, { cause: new AggregateError([cause, recovery]) });
      }
    throw cause;
  } finally {
    activating || fs9.rmSync(prep, { recursive: !0, force: !0 });
  }
}

// src/config/bundle-checksums.ts
import { createHash as createHash2 } from "node:crypto";
import fs10 from "node:fs";
import path10 from "node:path";

// scripts/package-layout.json
var package_layout_default = {
  common: [
    "plugin.json",
    "mcp_config.json",
    "hooks.json",
    "sidecars",
    "rules",
    "skills",
    "assets",
    "dist",
    "examples",
    "release-commits.json",
    "Install.ps1",
    "Uninstall.ps1",
    "scripts/install.ps1",
    "scripts/install.cmd",
    "scripts/uninstall.ps1",
    "scripts/windows",
    "LICENSE",
    "NOTICE",
    "README.md",
    "THIRD_PARTY_NOTICES.md",
    "ARCHITECTURE.md",
    "CHANGELOG.md",
    "docs/host",
    "docs/reviews",
    "docs/SCOPED-LICENSE.txt",
    "docs/PRIOR-INVENTORY.json",
    "docs/MCP-INVENTORY.json",
    "docs/INTEGRATED-TOOLS.md",
    "docs/MERGED-UI.md"
  ],
  sourceOnly: [
    "src",
    "tests",
    "scripts",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    ".gitignore",
    ".gitattributes",
    ".github",
    "docs/upstream"
  ]
};

// src/config/bundle-checksums.ts
var BUNDLE_CHECKSUMS = "SHA256SUMS.txt", maxManifestBytes = 16 * 1024 * 1024, fileStat = (file2) => fs10.lstatSync(file2, { throwIfNoEntry: !1 }), sourceBundleRoots = [...new Set(package_layout_default.sourceOnly.map((rel) => rel.split("/")[0]))];
function prepareBundleLayout(root, stage) {
  let sums = path10.join(root, BUNDLE_CHECKSUMS), stat2 = fileStat(sums), rawSource = fileStat(path10.join(root, "src/mcp/server.ts"))?.isFile() && fileStat(path10.join(root, "package.json"))?.isFile(), declaration = path10.join(stage, "scripts/package-layout.json"), candidate = fileStat(declaration), source = !1;
  if (stat2) {
    if (!stat2.isFile() || stat2.size > maxManifestBytes) throw Error("\u5F53\u524D\u5B89\u88C5\u5305\u7684 SHA256SUMS.txt \u65E0\u6CD5\u6838\u9A8C\uFF0C\u672A\u66F4\u65B0\u3002");
    let rows = parseReleaseChecksums(fs10.readFileSync(sums, "utf8")), dirs = /* @__PURE__ */ new Set();
    for (let rel of rows.keys())
      for (let i = rel.indexOf("/"); i >= 0; i = rel.indexOf("/", i + 1)) dirs.add(rel.slice(0, i));
    let required = candidate ? package_layout_default.common : [
      "plugin.json",
      "mcp_config.json",
      "hooks.json",
      "Install.ps1",
      "Uninstall.ps1",
      "scripts/windows",
      "sidecars",
      "rules",
      "skills",
      "dist"
    ];
    for (let rel of /* @__PURE__ */ new Set([
      ...required,
      "rules/AGENTS.md",
      "skills/comfyui-studio/SKILL.md",
      "scripts/windows/manage.mjs",
      "sidecars/comfyui-watcher/sidecar.json"
    ])) {
      let directory = dirs.has(rel);
      if (!directory && !rows.has(rel)) continue;
      let sameKind = (base) => {
        let st = fileStat(path10.join(base, rel));
        return directory ? st?.isDirectory() : st?.isFile();
      };
      if (!sameKind(root)) throw Error("\u5F53\u524D\u53D1\u884C\u5305\u5B58\u5728\u672C\u5730\u6539\u52A8\u6216\u7F3A\u5931\uFF0C\u672A\u66F4\u65B0\uFF1A" + rel);
      if (!sameKind(stage)) throw Error("\u76EE\u6807\u63D0\u4EA4\u7F3A\u5C11\u65E2\u6709\u53D1\u884C\u7EC4\u4EF6\uFF0C\u672A\u66F4\u65B0\uFF1A" + rel);
    }
    source = rows.has("src/mcp/server.ts") || rows.has("package-lock.json");
  }
  if (!source && rawSource)
    throw Error("\u5F53\u524D\u6E90\u7801\u76EE\u5F55\u7F3A\u5C11\u53EF\u6838\u9A8C\u7684\u6E90\u7801\u5305\u6E05\u5355\uFF0C\u65E0\u6CD5\u5B89\u5168\u539F\u5730\u66F4\u65B0\u3002\u8BF7\u5C06\u76EE\u6807\u63D0\u4EA4\u7684\u5B8C\u6574\u6E90\u7801\u89E3\u538B\u5230\u65B0\u76EE\u5F55\uFF0C\u6216\u4ECE\u5E72\u51C0 Git \u68C0\u51FA\u66F4\u65B0\u3002");
  let mismatch = "\u76EE\u6807\u7248\u672C\u4F7F\u7528\u4E0D\u540C\u6216\u4E0D\u5B8C\u6574\u7684\u53D1\u884C\u5E03\u5C40\uFF0C\u672A\u539F\u5730\u66F4\u65B0\u3002\u8BF7\u5C06\u76EE\u6807\u7248\u672C\u7684\u5B8C\u6574\u53D1\u884C\u5305\u89E3\u538B\u5230\u65B0\u76EE\u5F55\u3002";
  if (candidate) {
    if (!candidate.isFile() || candidate.size > 64 * 1024) throw Error(mismatch);
    let next;
    try {
      next = JSON.parse(fs10.readFileSync(declaration, "utf8"));
    } catch {
      throw Error(mismatch);
    }
    for (let key of ["common", "sourceOnly"]) {
      let values = next?.[key];
      if (!Array.isArray(values) || values.some((v) => typeof v != "string") || JSON.stringify([...values].sort()) !== JSON.stringify([...package_layout_default[key]].sort())) throw Error(mismatch);
    }
  } else {
    let packager = path10.join(stage, "scripts/package.mjs");
    if (fileStat(packager)?.isFile() && fs10.readFileSync(packager, "utf8").includes("./package-layout.json"))
      throw Error(mismatch);
  }
  if (source)
    for (let rel of [...package_layout_default.sourceOnly, "src/mcp/server.ts", "scripts/build.mjs", "scripts/package.mjs"]) {
      let st = fileStat(path10.join(stage, rel));
      if (!(["src", "tests", "scripts", ".github", "docs/upstream"].includes(rel) ? st?.isDirectory() : st?.isFile()))
        throw Error("\u76EE\u6807\u63D0\u4EA4\u7F3A\u5C11\u5B8C\u6574\u6E90\u7801\u5305\u6761\u76EE\uFF0C\u672A\u66F4\u65B0\uFF1A" + rel);
    }
  else if (stat2)
    for (let group of ["scripts", "docs"]) {
      let dir = path10.join(stage, group);
      if (!fileStat(dir)?.isDirectory()) continue;
      let keep = new Set(package_layout_default.common.filter((rel) => rel.startsWith(group + "/")).map((rel) => rel.split("/")[1]));
      for (let leaf of fs10.readdirSync(dir))
        keep.has(leaf) || fs10.rmSync(path10.join(dir, leaf), { recursive: !0, force: !0 });
    }
  return source;
}
function stageBundleChecksums(root, stage, swap) {
  let current = path10.join(root, BUNDLE_CHECKSUMS), previous = fileStat(current);
  if (!previous) return !1;
  let invalid = "\u5F53\u524D\u5B89\u88C5\u5305\u7684 SHA256SUMS.txt \u65E0\u6CD5\u6838\u9A8C\uFF0C\u672A\u66F4\u65B0\u3002\u8BF7\u4ECE\u5B8C\u6574\u53D1\u884C\u5305\u91CD\u65B0\u89E3\u538B\u3002";
  if (!previous.isFile() || previous.size > maxManifestBytes) throw Error(invalid);
  let baseline;
  try {
    baseline = parseReleaseChecksums(fs10.readFileSync(current, "utf8"));
  } catch {
    throw Error(invalid);
  }
  if (!baseline.has("plugin.json")) throw Error(invalid);
  let selected = new Set(swap.filter((rel) => fileStat(path10.join(stage, rel)))), remaining = /* @__PURE__ */ new Map(), managedDirs = /* @__PURE__ */ new Set();
  for (let [name, hash] of baseline) {
    if (!selected.has(name.split("/")[0])) continue;
    remaining.set(name, hash);
    let parent = name;
    for (; parent.includes("/"); )
      parent = parent.slice(0, parent.lastIndexOf("/")), managedDirs.add(parent);
  }
  let changed = (rel) => {
    throw Error("\u66F4\u65B0\u5C06\u8986\u76D6\u672C\u5730\u6539\u52A8\u3001\u7F3A\u5931\u6216\u4E0D\u5728\u539F\u6821\u9A8C\u6E05\u5355\u5185\u7684\u5185\u5BB9\uFF0C\u672A\u66F4\u65B0\u3002\u8BF7\u5148\u5907\u4EFD\u5E76\u4F7F\u7528\u5E72\u51C0\u7684\u53D1\u884C\u5305\uFF1A" + JSON.stringify(rel));
  }, buffer = Buffer.allocUnsafe(64 * 1024), checkLocal = (rel) => {
    let full = path10.join(root, rel), st = fileStat(full);
    if (st?.isDirectory() && managedDirs.has(rel)) {
      for (let leaf of fs10.readdirSync(full)) checkLocal(rel + "/" + leaf);
      return;
    }
    let hash = remaining.get(rel);
    if (!st?.isFile() || !hash) return changed(rel);
    let digest2 = createHash2("sha256"), fd2 = fs10.openSync(full, "r");
    try {
      for (let read; read = fs10.readSync(fd2, buffer, 0, buffer.length, null); )
        digest2.update(buffer.subarray(0, read));
    } finally {
      fs10.closeSync(fd2);
    }
    digest2.digest("hex") !== hash && changed(rel), remaining.delete(rel), baseline.delete(rel);
  };
  for (let rel of selected)
    fileStat(path10.join(root, rel)) && checkLocal(rel);
  remaining.size && changed(remaining.keys().next().value);
  let visit = (rel) => {
    assertReleasePath(rel);
    let full = path10.join(stage, rel), st = fs10.lstatSync(full);
    if (st.isDirectory())
      for (let leaf of fs10.readdirSync(full)) visit(rel + "/" + leaf);
    else if (st.isFile())
      baseline.set(rel, createHash2("sha256").update(fs10.readFileSync(full)).digest("hex"));
    else
      throw Error("\u66F4\u65B0\u5305\u5305\u542B\u975E\u666E\u901A\u6587\u4EF6\uFF0C\u672A\u66F4\u65B0\u3002");
  };
  for (let rel of selected) visit(rel);
  let nextPaths = releasePathRegistry();
  nextPaths(BUNDLE_CHECKSUMS);
  for (let rel of baseline.keys()) nextPaths(rel);
  let sums = [...baseline.keys()].sort().map((rel) => `${baseline.get(rel)}  ${rel}`).join(`
`) + `
`;
  if (Buffer.byteLength(sums) > maxManifestBytes) throw Error("\u66F4\u65B0\u5305\u7684\u6587\u4EF6\u6821\u9A8C\u6E05\u5355\u8FC7\u5927\uFF0C\u672A\u66F4\u65B0\u3002");
  return atomicWriteFile(path10.join(stage, BUNDLE_CHECKSUMS), sums), !0;
}

// src/config/managed-backup.ts
import fs11 from "node:fs";
import path11 from "node:path";
import { createHash as createHash3 } from "node:crypto";
var receiptName = "agy-comfyui.install-receipt.json";
function snapshotManagedInstall(root, updates) {
  if (isWithinDir(root, updates)) throw Error("\u66F4\u65B0\u5907\u4EFD\u76EE\u5F55\u4E0D\u80FD\u4F4D\u4E8E\u5F53\u524D\u5B89\u88C5\u76EE\u5F55\u5185\u3002");
  let receiptPath = path11.join(root, receiptName), stat2 = fs11.lstatSync(receiptPath);
  if (!stat2.isFile() || stat2.size > 16 * 1024 * 1024) throw Error("\u5F53\u524D\u5B89\u88C5\u6536\u636E\u4E0D\u53EF\u6838\u9A8C\uFF0C\u672A\u5378\u8F7D\u3002");
  let bytes = fs11.readFileSync(receiptPath), receipt = JSON.parse(bytes.toString("utf8"));
  if (receipt.id !== "agy-comfyui" || !receipt.files || typeof receipt.files != "object" || Array.isArray(receipt.files))
    throw Error("\u5F53\u524D\u5B89\u88C5\u6536\u636E\u65E0\u6548\uFF0C\u672A\u5378\u8F7D\u3002");
  fs11.mkdirSync(updates, { recursive: !0, mode: 448 });
  let backup = fs11.mkdtempSync(path11.join(updates, "rollback-"));
  try {
    let count = 0, copy = (rel) => {
      let target = path11.join(backup, rel), source = path11.join(root, rel);
      for (let leaf of fs11.readdirSync(source)) {
        let r = rel ? rel + "/" + leaf : leaf;
        if (r === receiptName) continue;
        let inPath = path11.join(source, leaf), out = path11.join(target, leaf), s = fs11.lstatSync(inPath), key = s.isDirectory() ? r + "/" : r;
        if (!Object.hasOwn(receipt.files, key)) throw Error("\u5B89\u88C5\u5185\u5BB9\u4E0E\u539F\u6536\u636E\u4E0D\u4E00\u81F4\uFF0C\u672A\u5378\u8F7D\u3002");
        let expected = receipt.files[key];
        if (s.isDirectory() && expected === "directory")
          fs11.mkdirSync(out, { mode: 448 }), count++, copy(r);
        else if (s.isFile() && typeof expected == "string" && /^[a-f0-9]{64}$/.test(expected)) {
          if (fs11.copyFileSync(inPath, out, fs11.constants.COPYFILE_EXCL), createHash3("sha256").update(fs11.readFileSync(out)).digest("hex") !== expected)
            throw Error("\u5B89\u88C5\u5907\u4EFD\u672A\u901A\u8FC7\u539F\u59CB\u6821\u9A8C\uFF0C\u672A\u5378\u8F7D\u3002");
          count++;
        } else throw Error("\u5B89\u88C5\u5907\u4EFD\u53D1\u73B0\u975E\u666E\u901A\u6587\u4EF6\uFF0C\u672A\u5378\u8F7D\u3002");
      }
    };
    if (copy(""), count !== Object.keys(receipt.files).length) throw Error("\u5B89\u88C5\u5907\u4EFD\u7F3A\u5C11\u539F\u6536\u636E\u6761\u76EE\uFF0C\u672A\u5378\u8F7D\u3002");
    return fs11.writeFileSync(path11.join(backup, receiptName), bytes, { flag: "wx", mode: 384 }), backup;
  } catch (error) {
    throw fs11.rmSync(backup, { recursive: !0, force: !0 }), error;
  }
}
function managedHandoff(backup, change, targetFree, restore) {
  let cleanup = () => {
    try {
      fs11.rmSync(backup, { recursive: !0, force: !0, maxRetries: 3, retryDelay: 80 });
      return;
    } catch {
      return "\u4E34\u65F6\u56DE\u9000\u5907\u4EFD\u672A\u80FD\u5B8C\u5168\u6E05\u7406\uFF0C\u53EF\u5728\u5173\u95ED\u76F8\u5173\u8FDB\u7A0B\u540E\u624B\u52A8\u6E05\u7406\uFF1A" + backup;
    }
  };
  try {
    change();
  } catch (cause) {
    try {
      if (!targetFree()) throw Error("\u5BBF\u4E3B\u4E2D\u5DF2\u6709\u540C\u540D\u6761\u76EE\uFF0C\u4E0D\u81EA\u52A8\u8986\u76D6\u3002");
      restore();
    } catch (recovery) {
      throw new Error(
        "\u53D7\u7BA1\u66F4\u65B0\u4E2D\u65AD\uFF0C\u672A\u8986\u76D6\u73B0\u6709\u5B89\u88C5\u3002\u5DF2\u4FDD\u7559\u7ECF\u6821\u9A8C\u7684\u539F\u7248\u5907\u4EFD\uFF1A" + backup,
        { cause: new AggregateError([cause, recovery]) }
      );
    }
    let warning = cleanup();
    throw new Error("\u53D7\u7BA1\u66F4\u65B0\u5931\u8D25\uFF0C\u539F\u7248\u5DF2\u4ECE\u6821\u9A8C\u8FC7\u7684\u5907\u4EFD\u6062\u590D\u3002" + (warning ?? ""), { cause });
  }
  return cleanup();
}

// release-commits.json
var release_commits_default = {
  "0.0.1": "5a106180bc01837a9f9139c141e322f59f196434",
  "0.0.2": "8a70767d3360ed168abe6c6afed41056bbf9ee51"
};

// src/config/updater.ts
var UPDATE_REPO_OWNER = "zhu748", UPDATE_REPO_NAME = "agy-comfyui", UPDATE_BRANCH = "main", UPDATE_REPO_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}`, DEFAULT_MANIFEST_URL = `https://raw.githubusercontent.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/${UPDATE_BRANCH}/plugin.json`, DEFAULT_COMMIT_URL = `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/commits/${UPDATE_BRANCH}`, DEFAULT_ARCHIVE_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/archive/refs/heads/${UPDATE_BRANCH}.zip`, MAX_JSON_BYTES = 1024 * 1024, MAX_ARCHIVE_BYTES = 64 * 1024 * 1024, FETCH_TIMEOUT_MS = 12e3, ARCHIVE_TIMEOUT_MS = 45e3, RELEASE_COMMITS_URL = `${DEFAULT_MANIFEST_URL.substring(0, DEFAULT_MANIFEST_URL.lastIndexOf("/"))}/release-commits.json`, BUILD_ORIGIN = "dist/build-origin.json", loopbackHost = (hostname) => ["127.0.0.1", "localhost", "[::1]"].includes(hostname), COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i, UPDATE_BRANCH_NAME = /^(?!-)(?!.*(?:\.\.|\/\.|\.lock(?:\/|$)))[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*$/, REQUIRED_RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "dist/mcp-server.mjs",
  "dist/ui/studio.html",
  "dist/ui/inline-card.html",
  "dist/hook.mjs",
  "dist/sidecar.mjs",
  "dist/scoped/configure.mjs",
  "dist/scoped/hook.mjs",
  "skills/comfyui-studio/SKILL.md"
], MANAGED_SYNC_ENTRIES = [
  "plugin.json",
  "release-commits.json",
  ".antigravity-plugin",
  "mcp_config.json",
  "hooks.json",
  "dist",
  "rules",
  "skills",
  "assets",
  "examples",
  "docs",
  "scripts",
  "Install.ps1",
  "Uninstall.ps1",
  "LICENSE",
  "LICENSE.md",
  "THIRD_PARTY_NOTICES.md",
  "THIRD_PARTY_LICENSES.txt",
  "NOTICE",
  "NOTICES.md",
  "licenses",
  "README.md",
  "REVIEW.zh-CN.md",
  "CHANGELOG.md",
  "ARCHITECTURE.md",
  "RESEARCH.md",
  "TEST_REPORT.md"
], operationMarkers = [
  ["BISECT_START", "bisect"],
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase/am"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["sequencer", "sequencer"]
];
function currentGitOperation(root) {
  let dir = runGit(root, ["rev-parse", "--absolute-git-dir"], 5e3);
  return operationMarkers.find(([name]) => fs12.lstatSync(path12.join(dir, name), { throwIfNoEntry: !1 }))?.[1];
}
var gitOperationAdvice = (kind) => `\u5F53\u524D Git \u5DE5\u4F5C\u6811\u6B63\u5728\u8FDB\u884C ${kind}\u3002\u81EA\u52A8\u66F4\u65B0\u4E0D\u4F1A\u7EE7\u7EED\u3001\u91CD\u7F6E\u6216\u5207\u6362\u6B64\u6B21\u64CD\u4F5C\uFF1B\u8BF7\u5148\u81EA\u884C\u5904\u7406\uFF0C\u7136\u540E\u91CD\u65B0\u68C0\u6D4B\u3002`;
function officialCommit(version, catalog = release_commits_default) {
  let key = version.replace(/^v/, "");
  if (!catalog || typeof catalog != "object" || !Object.hasOwn(catalog, key)) return;
  let entry = catalog[key];
  if (typeof entry == "string" && COMMIT_ID.test(entry)) return entry.toLowerCase();
}
function buildKind(commit, official, dirty) {
  return dirty ? "experimental" : commit ? commit.toLowerCase() === official ? "official" : "experimental" : "unknown";
}
function readBuildOrigin(root, version) {
  try {
    let file2 = path12.join(root, BUILD_ORIGIN), stat2 = fs12.lstatSync(file2);
    if (!stat2.isFile() || stat2.size > 4096) return {};
    let row = JSON.parse(fs12.readFileSync(file2, "utf8"));
    return row?.version !== version ? {} : {
      ...typeof row.commit == "string" && COMMIT_ID.test(row.commit) ? { commit: row.commit.toLowerCase() } : {},
      ...typeof row.branch == "string" && row.branch.length <= 120 && UPDATE_BRANCH_NAME.test(row.branch) ? { branch: row.branch } : {},
      ...typeof row.dirty == "boolean" ? { dirty: row.dirty } : {}
    };
  } catch {
    return {};
  }
}
function isTestVersion(version) {
  return (version.split("+")[0] || "").includes("-");
}
function parseSemver(raw) {
  let text = raw.trim();
  if (text.length > 160) return null;
  let m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(text);
  return !m || !m.slice(1, 4).every((n) => Number.isSafeInteger(Number(n))) || m[4]?.split(".").some((x) => /^0[0-9]+$/.test(x)) ? null : {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : []
  };
}
function compareSemver(aRaw, bRaw) {
  let a = parseSemver(aRaw), b = parseSemver(bRaw);
  if (!a || !b)
    return aRaw.localeCompare(bRaw);
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  let len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    let ai = a.prerelease[i], bi = b.prerelease[i];
    if (ai === void 0) return -1;
    if (bi === void 0) return 1;
    if (ai === bi) continue;
    let aNum = /^\d+$/.test(ai), bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      let an = BigInt(ai), bn = BigInt(bi);
      if (an !== bn) return an > bn ? 1 : -1;
    } else return aNum !== bNum ? aNum ? -1 : 1 : ai < bi ? -1 : 1;
  }
  return 0;
}
function resolvePluginRoot(startDir) {
  let envRoot = process.env.AGY_COMFYUI_PLUGIN_ROOT?.trim();
  if (envRoot) {
    let abs = path12.resolve(envRoot);
    if (fs12.existsSync(path12.join(abs, "plugin.json"))) return abs;
    throw new Error(`AGY_COMFYUI_PLUGIN_ROOT \u672A\u627E\u5230 plugin.json: ${abs}`);
  }
  let dir = path12.resolve(startDir || path12.dirname(fileURLToPath(import.meta.url)));
  for (let i = 0; i < 6; i++) {
    let pj = path12.join(dir, "plugin.json");
    if (fs12.existsSync(pj))
      try {
        if (JSON.parse(fs12.readFileSync(pj, "utf8"))?.name === UPDATE_REPO_NAME) return dir;
      } catch {
      }
    let parent = path12.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("\u65E0\u6CD5\u5B9A\u4F4D agy-comfyui \u63D2\u4EF6\u6839\u76EE\u5F55 (\u7F3A\u5C11 plugin.json)\u3002");
}
function assertTrustedUrl(rawUrl, allowLoopbackOverride) {
  let u = new URL(rawUrl), repoPath = `/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/`, trustedPath = u.origin === "https://api.github.com" ? `/repos${repoPath}` : ["https://github.com", "https://raw.githubusercontent.com"].includes(u.origin) ? repoPath : void 0;
  if (!(!u.username && !u.password && trustedPath && u.pathname.startsWith(trustedPath)) && !(allowLoopbackOverride && !u.username && !u.password && (u.protocol === "http:" || u.protocol === "https:") && loopbackHost(u.hostname)))
    throw new Error(`\u62D2\u7EDD\u8BBF\u95EE\u975E\u5B98\u65B9\u4E3B\u5206\u652F\u66F4\u65B0\u6E90: ${u.origin}`);
}
function resolveUpdateEndpoints(overrides) {
  let branch = overrides?.branch ?? UPDATE_BRANCH;
  if (branch.length > 120 || branch === "HEAD" || branch.endsWith(".") || !UPDATE_BRANCH_NAME.test(branch))
    throw Error("\u66F4\u65B0\u5206\u652F\u540D\u65E0\u6548\uFF0C\u8BF7\u586B\u5199\u5B98\u65B9\u4ED3\u5E93\u7684\u5206\u652F\u540D\u3002");
  let envManifest = process.env.AGY_COMFYUI_UPDATE_MANIFEST_URL?.trim(), envCommit = process.env.AGY_COMFYUI_UPDATE_COMMIT_URL?.trim(), envArchive = process.env.AGY_COMFYUI_UPDATE_ARCHIVE_URL?.trim(), customManifest = overrides?.manifestUrl || envManifest, ref = `refs/heads/${branch}`, manifestUrl = customManifest || DEFAULT_MANIFEST_URL.replace(`/${UPDATE_BRANCH}/plugin.json`, `/${ref}/plugin.json`), commitUrl = overrides?.commitUrl || envCommit || DEFAULT_COMMIT_URL.replace(/main$/, encodeURIComponent(ref)), archiveUrl = overrides?.archiveUrl || envArchive;
  return assertTrustedUrl(manifestUrl, !!(overrides?.manifestUrl || envManifest)), assertTrustedUrl(commitUrl, !!(overrides?.commitUrl || envCommit)), archiveUrl && assertTrustedUrl(archiveUrl, !0), { branch, manifestUrl, customManifest, commitUrl, archiveUrl };
}
function insideInstall(pluginRoot, location) {
  return isWithinDir(canonicalCandidate(pluginRoot), canonicalCandidate(location));
}
function updateStorageOutsideInstall(root, location) {
  let resolved = canonicalCandidate(location);
  if (insideInstall(root, resolved))
    throw Error("\u63D2\u4EF6\u66F4\u65B0\u6570\u636E\u76EE\u5F55\u4E0D\u80FD\u4F4D\u4E8E\u5B89\u88C5\u76EE\u5F55\u5185\u3002\u8BF7\u5C06 AGY_COMFYUI_DATA_DIR \u548C\u5176\u4E2D\u7684 updates \u6307\u5411\u72EC\u7ACB\u76EE\u5F55\uFF1B\u672A\u6267\u884C\u66F4\u65B0\u3002");
  return resolved;
}
function readUpdateState(dataDir, pluginRoot) {
  if (!dataDir) return null;
  try {
    let file2 = path12.join(dataDir, "update-state.json");
    if (insideInstall(pluginRoot, file2) || !fs12.existsSync(file2)) return null;
    let raw = JSON.parse(fs12.readFileSync(file2, "utf8"));
    return path12.resolve(raw.pluginRoot || "") !== path12.resolve(pluginRoot) ? null : raw;
  } catch {
    return null;
  }
}
function writeUpdateState(dataDir, patch) {
  if (dataDir)
    try {
      let file2 = path12.join(dataDir, "update-state.json");
      if (insideInstall(patch.pluginRoot, file2) || insideInstall(patch.pluginRoot, dataDir)) return;
      let prev = readUpdateState(dataDir, patch.pluginRoot) || { pluginRoot: patch.pluginRoot };
      atomicWriteJson(file2, { ...prev, ...patch });
    } catch {
    }
}
function runGit(pluginRoot, args, timeoutMs = 25e3) {
  return execFileSync2("git", ["-C", pluginRoot, ...args], {
    env: checkoutEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    windowsHide: !0
  }).trim();
}
function detectInstallInfo(pluginRootInput, dataDir) {
  return inspectPluginRoot(resolvePluginRoot(pluginRootInput), dataDir);
}
function verifiedLocalVersion(pluginRoot) {
  try {
    let file2 = path12.join(pluginRoot, "plugin.json"), st = fs12.lstatSync(file2);
    if (st.isFile() && st.size <= MAX_JSON_BYTES) {
      let meta = JSON.parse(fs12.readFileSync(file2, "utf8"));
      if (meta?.name === UPDATE_REPO_NAME && typeof meta.version == "string" && parseSemver(meta.version))
        return meta.version.trim();
    }
  } catch {
  }
  throw Error("\u5F53\u524D\u5B89\u88C5\u7684 plugin.json \u4E0D\u53EF\u6838\u9A8C\uFF0C\u8BF7\u786E\u8BA4\u63D2\u4EF6\u540D\u79F0\u3001\u7248\u672C\u548C\u76EE\u5F55\u3002");
}
function inspectPluginRoot(pluginRoot, dataDir) {
  let currentVersion = verifiedLocalVersion(pluginRoot), stored = readUpdateState(dataDir, pluginRoot), receiptFile = path12.join(pluginRoot, "agy-comfyui.install-receipt.json"), gitDir = path12.join(pluginRoot, ".git"), formal = officialCommit(currentVersion);
  if (isReceiptlessHostProfile(pluginRoot)) {
    let origin2 = readBuildOrigin(pluginRoot, currentVersion);
    return {
      pluginRoot,
      installMode: "host-profile",
      currentVersion,
      isTestBuild: isTestVersion(currentVersion),
      localCommitSha: origin2.commit,
      localBranch: origin2.branch,
      dirty: origin2.dirty,
      buildKind: buildKind(origin2.commit, formal, origin2.dirty),
      officialCommitSha: formal,
      lastCheckedAt: stored?.lastCheckedAt,
      lastUpdatedAt: stored?.lastUpdatedAt
    };
  }
  if (!fs12.existsSync(receiptFile) && fs12.existsSync(gitDir)) {
    let localCommitSha, localBranch, dirty, top, limited = !1, gitOperation;
    try {
      top = runGit(pluginRoot, ["rev-parse", "--show-toplevel"], 5e3), localCommitSha = runGit(pluginRoot, ["rev-parse", "HEAD"], 5e3), localBranch = runGit(pluginRoot, ["rev-parse", "--abbrev-ref", "HEAD"], 5e3), gitOperation = currentGitOperation(pluginRoot), limited = limitedCheckoutIndex(pluginRoot), dirty = runGit(pluginRoot, ["status", "--porcelain", "--untracked-files=normal"], 5e3).length > 0 || (limited ? void 0 : !1);
    } catch {
    }
    return top !== void 0 && assertCheckoutRoot(pluginRoot, top), {
      pluginRoot,
      installMode: "git",
      currentVersion,
      isTestBuild: isTestVersion(currentVersion),
      buildKind: dirty === void 0 ? "unknown" : buildKind(localCommitSha, formal, dirty),
      ...limited ? { gitIndexLimited: !0 } : {},
      ...gitOperation ? { gitOperation } : {},
      officialCommitSha: formal,
      localCommitSha,
      localBranch,
      dirty,
      lastCheckedAt: stored?.lastCheckedAt,
      lastUpdatedAt: stored?.lastUpdatedAt
    };
  }
  let origin = readBuildOrigin(pluginRoot, currentVersion), bundleIdentity = {
    localCommitSha: origin.commit,
    localBranch: origin.branch,
    dirty: origin.dirty,
    buildKind: buildKind(origin.commit, formal, origin.dirty),
    officialCommitSha: formal
  };
  if (fs12.existsSync(receiptFile)) {
    let receiptSidecar = !1;
    try {
      let receipt = JSON.parse(fs12.readFileSync(receiptFile, "utf8"));
      receiptSidecar = typeof receipt.sidecarDefinition == "boolean" ? receipt.sidecarDefinition : fs12.existsSync(path12.join(pluginRoot, "sidecars"));
    } catch {
    }
    return {
      pluginRoot,
      installMode: "managed",
      currentVersion,
      isTestBuild: isTestVersion(currentVersion),
      ...bundleIdentity,
      receiptSidecar,
      lastCheckedAt: stored?.lastCheckedAt,
      lastUpdatedAt: stored?.lastUpdatedAt
    };
  }
  return {
    pluginRoot,
    installMode: "bundle",
    currentVersion,
    isTestBuild: isTestVersion(currentVersion),
    ...bundleIdentity,
    lastCheckedAt: stored?.lastCheckedAt,
    lastUpdatedAt: stored?.lastUpdatedAt
  };
}
async function fetchBoundedBuffer(url, maxBytes, timeoutMs, headers = {}) {
  let signal = AbortSignal.timeout(timeoutMs), current = url, res;
  for (let hop = 0; res = await fetch(current, {
    redirect: "manual",
    headers: {
      "Cache-Control": "no-cache",
      "User-Agent": `agy-comfyui/${VERSION}`,
      ...headers
    },
    signal
  }), !![301, 302, 303, 307, 308].includes(res.status); hop++) {
    let location = res.headers.get("location");
    if (await res.body?.cancel(), !location || hop >= 3) throw Error("\u66F4\u65B0\u6E90\u91CD\u5B9A\u5411\u65E0\u6548\u6216\u6B21\u6570\u8FC7\u591A\u3002");
    let from = new URL(current), target = new URL(location, from), codeload = target.origin === "https://codeload.github.com" && target.pathname.startsWith(`/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/`), loopback = loopbackHost(from.hostname);
    if (target.username || target.password || loopback && target.origin !== from.origin)
      throw Error("\u66F4\u65B0\u91CD\u5B9A\u5411\u4E0D\u5C5E\u4E8E\u540C\u4E00\u53D7\u4FE1\u6765\u6E90\u3002");
    codeload || assertTrustedUrl(target.href, loopback), current = target.href;
  }
  if (!res.ok)
    throw await res.body?.cancel(), new Error(`HTTP ${res.status} (${res.statusText || "\u8BF7\u6C42\u5931\u8D25"}): ${url}`);
  let cl = Number(res.headers.get("content-length"));
  if (Number.isFinite(cl) && cl > maxBytes)
    throw await res.body?.cancel(), new Error(`\u8FDC\u7A0B\u54CD\u5E94\u8D85\u8FC7 ${Math.round(maxBytes / 1024 / 1024)} MiB \u9650\u5236`);
  if (!res.body) return Buffer.alloc(0);
  let reader = res.body.getReader(), chunks = [], total = 0;
  try {
    for (; ; ) {
      let r = await reader.read();
      if (r.done) break;
      if (total += r.value.byteLength, total > maxBytes)
        throw await reader.cancel(), new Error(`\u8FDC\u7A0B\u4E0B\u8F7D\u8D85\u8FC7 ${Math.round(maxBytes / 1024 / 1024)} MiB \u9650\u5236`);
      chunks.push(r.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}
function isStandardManagedPath(root) {
  let target = path12.join(os3.homedir(), ".gemini", "config", "plugins", UPDATE_REPO_NAME);
  try {
    return path12.relative(fs12.realpathSync(target), fs12.realpathSync(root)) === "";
  } catch {
    return !1;
  }
}
var hostProfileAdvice = "\u5F53\u524D\u4E3A\u5BBF\u4E3B\u6807\u51C6\u63D2\u4EF6\u76EE\u5F55\uFF0C\u6CA1\u6709\u53D7\u7BA1\u5B89\u88C5\u6536\u636E\uFF1B\u8BF7\u7528\u539F\u5B89\u88C5\u65B9\u5F0F\u5347\u7EA7\u3002\u4E0D\u8981\u5728\u6B64\u76EE\u5F55\u6267\u884C\u4FBF\u643A\u8986\u76D6\u3001\u53D7\u7BA1\u5378\u8F7D\u6216\u81EA\u52A8\u6062\u590D\u3002";
function isReceiptlessHostProfile(root) {
  return isStandardManagedPath(root) && !fs12.lstatSync(path12.join(root, "agy-comfyui.install-receipt.json"), { throwIfNoEntry: !1 })?.isFile();
}
function commandPath(value) {
  return "'" + value.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
}
var mixedInstallAdvice = "\u5F53\u524D\u76EE\u5F55\u540C\u65F6\u5305\u542B\u53D7\u7BA1\u5B89\u88C5\u6536\u636E\u548C Git \u5143\u6570\u636E\uFF0C\u4E0D\u80FD\u7528 Git \u5FEB\u8FDB\u6216\u53D7\u7BA1\u91CD\u88C5\u6765\u66F4\u65B0\u8FD9\u4EFD\u6DF7\u5408\u5B89\u88C5\u3002\u8BF7\u5355\u72EC\u4FDD\u7559\u5907\u4EFD\u5E76\u6838\u5BF9\u539F\u5B89\u88C5\u65B9\u5F0F\u3002";
function hasMixedInstall(root) {
  return !!fs12.lstatSync(path12.join(root, "agy-comfyui.install-receipt.json"), { throwIfNoEntry: !1 }) && !!fs12.lstatSync(path12.join(root, ".git"), { throwIfNoEntry: !1 });
}
function buildManualCommands(info, branch, commit) {
  if (info.installMode === "host-profile") return [hostProfileAdvice];
  if (info.gitOperation) return [gitOperationAdvice(info.gitOperation)];
  if (info.gitIndexLimited) return [limitedIndexAdvice];
  if (hasMixedInstall(info.pluginRoot)) return [mixedInstallAdvice];
  if (info.installMode === "managed" && !isStandardManagedPath(info.pluginRoot))
    return ["\u5F53\u524D\u76EE\u5F55\u4E0D\u662F\u672C\u673A\u914D\u7F6E\u4E2D\u7684\u6807\u51C6\u53D7\u7BA1\u5B89\u88C5\uFF1B\u8BF7\u4ECE\u5B9E\u9645\u5B89\u88C5\u76EE\u5F55\u91CD\u65B0\u68C0\u6D4B\uFF0C\u4E0D\u8981\u5728\u6B64\u526F\u672C\u6267\u884C\u53D7\u7BA1\u5378\u8F7D\u3002"];
  let configure = `node ${commandPath(path12.join(info.pluginRoot, "dist", "scoped", "configure.mjs"))}`;
  return [commit ? `${configure} --update --branch "${branch}" --expected-commit "${commit}"` : `${configure} --check-update --branch "${branch}"`];
}
async function checkPluginUpdate(options = {}) {
  return checkUpdateForInstall(options, detectInstallInfo(options.pluginRoot, options.dataDir));
}
async function checkUpdateForInstall(options, info) {
  let { branch, manifestUrl, customManifest, commitUrl } = resolveUpdateEndpoints(options), remoteCommitSha, remoteCommitMessage, remoteCommitDate, remoteCommitUrl, commitCheckNote;
  try {
    let commitBuf = await fetchBoundedBuffer(commitUrl, MAX_JSON_BYTES, FETCH_TIMEOUT_MS, {
      Accept: "application/vnd.github+json"
    }), commitJson = JSON.parse(commitBuf.toString("utf8"));
    typeof commitJson?.sha == "string" && COMMIT_ID.test(commitJson.sha) && (remoteCommitSha = commitJson.sha.toLowerCase()), typeof commitJson?.commit?.message == "string" && (remoteCommitMessage = commitJson.commit.message.split(/\r?\n/)[0].slice(0, 200)), remoteCommitDate = commitJson?.commit?.committer?.date || commitJson?.commit?.author?.date, remoteCommitUrl = typeof commitJson?.html_url == "string" ? commitJson.html_url : void 0;
  } catch (err2) {
    commitCheckNote = `\u672A\u80FD\u83B7\u53D6 ${branch} \u5206\u652F\u7684\u63D0\u4EA4\u8BE6\u60C5 (${err2 instanceof Error ? err2.message : String(err2)})\uFF0C\u5DF2\u6309 plugin.json \u7248\u672C\u53F7\u5BF9\u6BD4\u3002`;
  }
  let pinnedManifest = !customManifest && remoteCommitSha ? DEFAULT_MANIFEST_URL.replace(`/${UPDATE_BRANCH}/plugin.json`, `/${remoteCommitSha}/plugin.json`) : manifestUrl, manifestBuf = await fetchBoundedBuffer(pinnedManifest, MAX_JSON_BYTES, FETCH_TIMEOUT_MS, { Accept: "application/json" }), remoteMeta;
  try {
    remoteMeta = JSON.parse(manifestBuf.toString("utf8"));
  } catch {
    throw new Error(`\u8FDC\u7A0B ${branch} \u5206\u652F plugin.json \u89E3\u6790\u5931\u8D25\u3002`);
  }
  if (remoteMeta?.name !== UPDATE_REPO_NAME || typeof remoteMeta?.version != "string" || !parseSemver(remoteMeta.version))
    throw new Error(`\u8FDC\u7A0B ${branch} \u5206\u652F plugin.json \u7F3A\u5C11\u6709\u6548\u7684\u63D2\u4EF6\u540D\u79F0\u6216 SemVer \u7248\u672C\u53F7\u3002`);
  let remoteVersion = remoteMeta.version.trim(), localFormal = info.officialCommitSha, remoteFormal = officialCommit(remoteVersion);
  if (!customManifest && (!localFormal || !remoteFormal))
    try {
      let catalog = JSON.parse((await fetchBoundedBuffer(RELEASE_COMMITS_URL, MAX_JSON_BYTES, FETCH_TIMEOUT_MS)).toString("utf8"));
      localFormal ??= officialCommit(info.currentVersion, catalog), remoteFormal ??= officialCommit(remoteVersion, catalog);
    } catch {
    }
  let verCmp = compareSemver(remoteVersion, info.currentVersion), updateAvailable = !1, updateReason = "up_to_date";
  if (verCmp > 0)
    updateAvailable = !0, updateReason = "version_newer";
  else if (verCmp < 0)
    updateAvailable = !1, updateReason = "local_ahead";
  else if (remoteCommitSha && !info.localCommitSha && info.installMode !== "git")
    updateAvailable = !0, updateReason = "commit_unknown", commitCheckNote ??= "\u5F53\u524D\u5B89\u88C5\u5305\u672A\u8BB0\u5F55\u6765\u6E90\u63D0\u4EA4\u3002\u786E\u8BA4\u66F4\u65B0\u53EF\u5B89\u88C5\u5E76\u8BB0\u5F55\u672C\u6B21\u6838\u5BF9\u7684\u63D0\u4EA4\u3002";
  else if (remoteCommitSha && options.branch !== void 0 && info.localBranch && info.localBranch !== branch)
    updateAvailable = !0, updateReason = "branch_changed";
  else if (info.localCommitSha && remoteCommitSha && remoteCommitSha !== info.localCommitSha.toLowerCase()) {
    if (updateAvailable = !0, updateReason = "commit_ahead", info.installMode === "git" && info.localBranch === branch)
      try {
        runGit(info.pluginRoot, ["merge-base", "--is-ancestor", remoteCommitSha, info.localCommitSha], 5e3), updateReason = "local_ahead", updateAvailable = !1;
      } catch {
      }
  } else info.dirty && remoteCommitSha && info.installMode !== "git" ? (updateAvailable = !0, updateReason = "commit_ahead", commitCheckNote ??= "\u5F53\u524D\u5B89\u88C5\u5305\u7531\u542B\u672C\u5730\u4FEE\u6539\u7684\u6E90\u7801\u6784\u5EFA\u3002\u786E\u8BA4\u66F4\u65B0\u53EF\u5B89\u88C5\u5DF2\u6838\u5BF9\u7684\u5206\u652F\u5185\u5BB9\u3002") : (!info.localCommitSha || !remoteCommitSha) && (updateReason = "version_match_only", commitCheckNote ??= `\u6E05\u5355\u7248\u672C\u4E00\u81F4\uFF0C\u4F46\u63D0\u4EA4\u65E0\u6CD5\u6838\u5B9E\u3002\u8BF7\u91CD\u65B0\u68C0\u67E5 ${branch} \u5206\u652F\u3002`);
  info.gitOperation && (commitCheckNote = [commitCheckNote, gitOperationAdvice(info.gitOperation)].filter(Boolean).join(" ")), info.gitIndexLimited && (updateReason === "up_to_date" && (updateReason = "version_match_only"), commitCheckNote = [commitCheckNote, limitedIndexAdvice].filter(Boolean).join(" ")), info.installMode === "host-profile" && (commitCheckNote = [commitCheckNote, hostProfileAdvice].filter(Boolean).join(" "));
  let checkedAt = (/* @__PURE__ */ new Date()).toISOString();
  return writeUpdateState(options.dataDir, { pluginRoot: info.pluginRoot, lastCheckedAt: checkedAt }), {
    ok: !0,
    repository: UPDATE_REPO_URL,
    branch,
    pluginRoot: info.pluginRoot,
    installMode: info.installMode,
    currentVersion: info.currentVersion,
    isTestBuild: info.isTestBuild,
    localCommitSha: info.localCommitSha,
    localBranch: info.localBranch,
    dirty: info.dirty,
    remoteVersion,
    remoteIsTestBuild: isTestVersion(remoteVersion),
    ...info.gitIndexLimited ? { gitIndexLimited: !0 } : {},
    ...info.gitOperation ? { gitOperation: info.gitOperation } : {},
    localBuildKind: info.installMode === "git" && info.dirty === void 0 ? "unknown" : buildKind(info.localCommitSha, localFormal, info.dirty),
    remoteBuildKind: buildKind(remoteCommitSha, remoteFormal),
    officialCommitSha: localFormal,
    remoteOfficialCommitSha: remoteFormal,
    remoteCommitSha,
    remoteCommitMessage,
    remoteCommitDate,
    remoteCommitUrl,
    updateAvailable,
    updateReason,
    checkedAt,
    ...commitCheckNote ? { commitCheckNote } : {},
    manualCommands: buildManualCommands(info, branch, remoteCommitSha)
  };
}
function extractArchiveToStage(zipBuf, stageDir) {
  let expanded = 0, entries = 0, regularFiles = 0, names = /* @__PURE__ */ new Set(), register = releasePathRegistry(), unpacked = unzipSync(new Uint8Array(zipBuf), { filter: (entry) => {
    let directory = entry.name.endsWith("/"), name = directory ? entry.name.slice(0, -1) : entry.name;
    if (expanded += entry.originalSize, ++entries > 1e4 || entry.originalSize > 48 * 1024 * 1024 || expanded > 192 * 1024 * 1024)
      throw Error("\u66F4\u65B0\u5305\u7684\u89E3\u538B\u5927\u5C0F\u6216\u6761\u76EE\u6570\u8D85\u8FC7\u4E0A\u9650\uFF0C\u672A\u5B89\u88C5\u3002");
    if (names.has(name)) throw Error("\u66F4\u65B0\u538B\u7F29\u5305\u5305\u542B\u91CD\u590D\u7684\u8DEF\u5F84\uFF0C\u672A\u5B89\u88C5\u3002");
    return register(name, directory ? "directory" : "file"), names.add(name), directory || regularFiles++, !directory;
  } }), keys = Object.keys(unpacked);
  if (keys.length !== regularFiles) throw Error("\u66F4\u65B0\u538B\u7F29\u5305\u672A\u80FD\u5B8C\u6574\u89E3\u7801\uFF0C\u672A\u5B89\u88C5\u3002");
  if (!keys.length) throw Error("\u4E0B\u8F7D\u7684\u5206\u652F\u538B\u7F29\u5305\u4E3A\u7A7A\u3002");
  let first = keys[0].split("/")[0], prefix = keys.every((k) => k.startsWith(first + "/")) && Object.hasOwn(unpacked, first + "/plugin.json") ? first + "/" : "";
  for (let [name, data] of Object.entries(unpacked)) {
    let rel = name.slice(prefix.length);
    if (rel.split("/")[0].toLowerCase() === ".git") continue;
    let dest = path12.resolve(stageDir, rel);
    if (!isWithinDir(stageDir, dest) || dest === path12.resolve(stageDir))
      throw Error("\u53D1\u73B0\u8D8A\u754C\u538B\u7F29\u6761\u76EE: " + JSON.stringify(name));
    fs12.mkdirSync(path12.dirname(dest), { recursive: !0 }), fs12.writeFileSync(dest, data, { flag: "wx" });
  }
}
function validateExtractedPluginDir(dir) {
  for (let rel of REQUIRED_RUNTIME_FILES) {
    let full = path12.join(dir, rel);
    if (!fs12.existsSync(full) || !fs12.statSync(full).isFile())
      throw new Error(`\u8FDC\u7A0B main \u5206\u652F\u5305\u7F3A\u5C11\u5FC5\u8981\u8FD0\u884C\u6587\u4EF6: ${rel}`);
  }
  let meta = JSON.parse(fs12.readFileSync(path12.join(dir, "plugin.json"), "utf8"));
  if (meta?.name !== UPDATE_REPO_NAME || typeof meta?.version != "string" || !parseSemver(meta.version))
    throw new Error("\u66F4\u65B0\u5305\u7684 plugin.json \u6821\u9A8C\u5931\u8D25\u3002");
  return meta.version.trim();
}
function isExecutableFile(candidatePath) {
  try {
    return fs12.statSync(candidatePath).isFile() ? (process.platform !== "win32" && fs12.accessSync(candidatePath, fs12.constants.X_OK), !0) : !1;
  } catch {
    return !1;
  }
}
function findOfficialAgyCli(explicitPath) {
  let leaf = process.platform === "win32" ? "agy.exe" : "agy", direct = explicitPath?.trim() || process.env.AGY_CLI?.trim();
  if (direct) return path12.isAbsolute(direct) && (process.platform !== "win32" || path12.extname(direct).toLowerCase() === ".exe") && isExecutableFile(direct) ? direct : null;
  let searchDirs = [];
  for (let dir of (process.env.PATH || "").split(path12.delimiter))
    dir = dir.replace(/^"(.*)"$/, "$1"), dir && path12.isAbsolute(dir) && searchDirs.push(dir);
  let home = os3.homedir();
  if (process.platform === "win32") {
    let localAppData = process.env.LOCALAPPDATA?.trim() || path12.join(home, "AppData", "Local");
    searchDirs.push(
      path12.join(localAppData, "Programs", "antigravity", "bin"),
      path12.join(localAppData, "Antigravity", "bin"),
      path12.join(localAppData, "Programs", "Antigravity"),
      path12.join(home, ".gemini", "bin")
    );
  } else
    searchDirs.push(
      path12.join(home, ".gemini", "bin"),
      path12.join(home, ".local", "bin"),
      "/opt/antigravity/bin",
      "/usr/local/bin",
      ...process.platform === "darwin" ? ["/Applications/Antigravity.app/Contents/Resources/app/bin"] : []
    );
  let seen = /* @__PURE__ */ new Set();
  for (let dir of searchDirs) {
    let resolvedDir = path12.resolve(dir);
    if (seen.has(resolvedDir)) continue;
    seen.add(resolvedDir);
    let p = path12.join(resolvedDir, leaf);
    if (isExecutableFile(p)) return p;
  }
  return null;
}
var managedEntries = /* @__PURE__ */ new Set([...MANAGED_SYNC_ENTRIES, ...sourceBundleRoots, "sidecars", BUNDLE_CHECKSUMS]);
async function applyPluginUpdate(options = {}) {
  if (options.confirm !== !0) throw Error("\u6267\u884C\u63D2\u4EF6\u66F4\u65B0\u4F1A\u66FF\u6362\u5F53\u524D\u63D2\u4EF6\u6587\u4EF6\uFF0C\u8BF7\u4F20 confirm: true \u660E\u786E\u786E\u8BA4\u3002");
  let root;
  try {
    root = resolvePluginRoot(options.pluginRoot);
  } catch (error) {
    let target = process.env.AGY_COMFYUI_PLUGIN_ROOT?.trim() || options.pluginRoot;
    if (!target || !fs12.lstatSync(path12.join(target, BUNDLE_TRANSACTION_DIR), { throwIfNoEntry: !1 })?.isDirectory())
      throw error;
    root = path12.resolve(target);
  }
  if (root = fs12.realpathSync(root), isReceiptlessHostProfile(root)) throw Error(hostProfileAdvice);
  if (hasMixedInstall(root)) throw Error(mixedInstallAdvice);
  if (options.dataDir) {
    let dataDir = updateStorageOutsideInstall(root, options.dataDir);
    updateStorageOutsideInstall(root, path12.join(dataDir, "updates")), updateStorageOutsideInstall(root, path12.join(dataDir, "update-state.json")), options = { ...options, dataDir };
  }
  let release = await import_proper_lockfile5.default.lock(root, {
    realpath: !1,
    stale: 3e5,
    retries: 0,
    lockfilePath: root + ".agy-comfyui-update.lock"
  });
  try {
    if (isStandardManagedPath(root)) {
      if (isReceiptlessHostProfile(root)) throw Error(hostProfileAdvice);
      if (fs12.lstatSync(path12.join(root, BUNDLE_TRANSACTION_DIR), { throwIfNoEntry: !1 }))
        throw Error("\u5BBF\u4E3B\u63D2\u4EF6\u76EE\u5F55\u5B58\u5728\u4FBF\u643A\u66F4\u65B0\u6062\u590D\u8BB0\u5F55\uFF0C\u5DF2\u4FDD\u7559\u76EE\u5F55\u4E0E\u8BB0\u5F55\uFF1B\u8BF7\u6838\u5BF9\u539F\u5B89\u88C5\u65B9\u5F0F\uFF0C\u672A\u81EA\u52A8\u6062\u590D\u3002");
    } else
      recoverBundleSwap(root, managedEntries);
    if (hasMixedInstall(root)) throw Error(mixedInstallAdvice);
    return verifiedLocalVersion(root), await applyCheckedUpdate(options, root);
  } finally {
    await release();
  }
}
async function applyCheckedUpdate(options, root) {
  let before = inspectPluginRoot(root, options.dataDir);
  if (before.gitOperation) throw Error(gitOperationAdvice(before.gitOperation));
  if (before.gitIndexLimited) throw Error(limitedIndexAdvice);
  let check = await checkUpdateForInstall(options, before), info = inspectPluginRoot(root, options.dataDir);
  if (info.gitOperation) throw Error(gitOperationAdvice(info.gitOperation));
  if (info.currentVersion !== before.currentVersion || info.installMode !== before.installMode || info.localCommitSha !== before.localCommitSha || info.localBranch !== before.localBranch || info.dirty !== before.dirty || info.gitIndexLimited !== before.gitIndexLimited || info.receiptSidecar !== before.receiptSidecar)
    throw Error("\u68C0\u6D4B\u540E\u672C\u5730\u5B89\u88C5\u5DF2\u53D8\u5316\uFF0C\u672A\u66F4\u65B0\u3002\u8BF7\u91CD\u65B0\u68C0\u67E5\u3002");
  if (info.installMode === "host-profile") throw Error(hostProfileAdvice);
  let { archiveUrl } = resolveUpdateEndpoints(options), branch = check.branch;
  if (options.expectedCommitSha !== void 0 && (!COMMIT_ID.test(options.expectedCommitSha) || options.expectedCommitSha.toLowerCase() !== check.remoteCommitSha))
    throw Error(`\u68C0\u6D4B\u540E ${branch} \u7684\u76EE\u6807\u63D0\u4EA4\u5DF2\u53D8\u5316\u6216\u65E0\u6CD5\u786E\u8BA4\uFF0C\u8BF7\u91CD\u65B0\u68C0\u6D4B\u540E\u518D\u66F4\u65B0\u3002`);
  let updateLabel = check.remoteBuildKind === "experimental" ? "\u5B9E\u9A8C\u7248\u672C\u66F4\u65B0" : "\u63D2\u4EF6\u66F4\u65B0";
  if (check.updateReason === "local_ahead")
    return {
      ok: !1,
      updated: !1,
      alreadyUpToDate: !1,
      method: "none",
      requiresReload: !1,
      repository: check.repository,
      branch: check.branch,
      pluginRoot: info.pluginRoot,
      installMode: info.installMode,
      previousVersion: info.currentVersion,
      newVersion: check.remoteVersion,
      previousSha: info.localCommitSha,
      newSha: check.remoteCommitSha,
      message: `\u672C\u5730\u7248\u672C\u6216\u6240\u9009\u5206\u652F\u63D0\u4EA4\u9886\u5148\u4E8E ${branch} (${info.currentVersion})\uFF0C\u5DF2\u62D2\u7EDD\u964D\u7EA7\u8986\u76D6\u3002`
    };
  if (!check.updateAvailable && (check.updateReason === "up_to_date" || check.updateReason === "version_match_only"))
    return {
      ok: !0,
      updated: !1,
      alreadyUpToDate: check.updateReason === "up_to_date",
      method: "none",
      requiresReload: !1,
      repository: check.repository,
      branch: check.branch,
      pluginRoot: info.pluginRoot,
      installMode: info.installMode,
      previousVersion: info.currentVersion,
      newVersion: check.remoteVersion,
      previousSha: info.localCommitSha,
      newSha: check.remoteCommitSha,
      newBuildKind: check.remoteBuildKind,
      message: check.updateReason === "version_match_only" ? `\u6E05\u5355\u7248\u672C\u76F8\u540C (${info.currentVersion})\uFF0C\u63D0\u4EA4\u672A\u6838\u5B9E\u3002` : `\u5F53\u524D\u5DF2\u662F GitHub ${branch} \u5206\u652F\u6700\u65B0\u7248\u672C (${info.currentVersion})\u3002`
    };
  if (!check.remoteCommitSha)
    throw Error(`\u65E0\u6CD5\u786E\u8BA4\u5B98\u65B9 ${branch} \u5206\u652F\u7684\u5B8C\u6574\u63D0\u4EA4 ID\uFF0C\u8BF7\u7A0D\u540E\u91CD\u65B0\u68C0\u67E5\u3002`);
  let remoteCommitSha = check.remoteCommitSha;
  if (info.installMode === "managed" && !isStandardManagedPath(info.pluginRoot))
    throw Error("\u5F53\u524D\u76EE\u5F55\u4E0D\u662F\u672C\u673A\u914D\u7F6E\u4E2D\u7684\u6807\u51C6\u53D7\u7BA1\u5B89\u88C5\uFF1B\u672A\u6267\u884C\u53D7\u7BA1\u5378\u8F7D\u6216\u8986\u76D6\u3002");
  if (info.installMode === "git") {
    if (info.dirty !== !1)
      throw new Error("\u5F53\u524D Git \u5DE5\u4F5C\u533A\u5B58\u5728\u672A\u63D0\u4EA4\u7684\u672C\u5730\u4FEE\u6539\uFF0C\u5DF2\u4E2D\u6B62\u66F4\u65B0\uFF1B\u8BF7\u5148\u63D0\u4EA4\u66F4\u6539\u6216\u59A5\u5584\u4FDD\u5B58\u540E\u6062\u590D\u5E72\u51C0\u7684\u5DE5\u4F5C\u533A\u3002");
    let switching = info.localBranch !== branch;
    if (switching && options.branch === void 0)
      throw new Error(`\u5F53\u524D\u4F4D\u4E8E\u5206\u652F "${info.localBranch}"\uFF0C\u8BF7\u660E\u786E\u9009\u62E9\u8981\u66F4\u65B0\u7684\u5206\u652F\u3002`);
    runGit(info.pluginRoot, ["fetch", "--no-tags", "origin", `refs/heads/${branch}`], 3e4);
    let fetched = runGit(info.pluginRoot, ["rev-parse", "FETCH_HEAD^{commit}"], 5e3);
    if (fetched.toLowerCase() !== remoteCommitSha)
      throw new Error(`\u83B7\u53D6\u7684 origin/${branch} \u4E0E\u672C\u6B21\u68C0\u67E5\u7684\u5B98\u65B9\u63D0\u4EA4\u4E0D\u4E00\u81F4\uFF0C\u8BF7\u91CD\u65B0\u68C0\u67E5\u3002`);
    let remoteJson = runGit(info.pluginRoot, ["show", `${fetched}:plugin.json`], 1e4), parsedRemote = JSON.parse(remoteJson);
    if (parsedRemote?.name !== UPDATE_REPO_NAME || !parsedRemote?.version || !parseSemver(parsedRemote.version))
      throw new Error(`origin/${branch} \u7684 plugin.json \u6821\u9A8C\u5931\u8D25\u3002`);
    if (parsedRemote.version !== check.remoteVersion)
      throw new Error("\u83B7\u53D6\u7684\u63D2\u4EF6\u6E05\u5355\u7248\u672C\u4E0E\u672C\u6B21\u68C0\u67E5\u4E0D\u4E00\u81F4\uFF0C\u672A\u5408\u5E76\u3002\u8BF7\u91CD\u65B0\u68C0\u67E5\u3002");
    for (let rel of REQUIRED_RUNTIME_FILES) {
      let entry = runGit(info.pluginRoot, ["ls-tree", "--full-tree", fetched, "--", rel], 5e3);
      if (!/^100(?:644|755) blob [a-f0-9]+\t/.test(entry))
        throw new Error(`origin/${branch} \u7F3A\u5C11\u5E38\u89C4\u8FD0\u884C\u6587\u4EF6 ${rel}\uFF0C\u672A\u66F4\u65B0\u3002`);
    }
    let readBranchHead = () => {
      try {
        return runGit(info.pluginRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], 5e3);
      } catch (error) {
        if (error.status === 1) return;
        throw error;
      }
    }, branchHead = switching ? readBranchHead() : info.localCommitSha;
    if (branchHead && runGit(info.pluginRoot, ["merge-base", branchHead, fetched], 5e3) !== branchHead)
      throw Error(`\u672C\u5730 ${branch} \u9886\u5148\u6216\u4E0E\u5B98\u65B9\u63D0\u4EA4\u5206\u53C9\uFF0C\u65E0\u6CD5\u5FEB\u8FDB\u3002`);
    let activeOperation = currentGitOperation(info.pluginRoot);
    if (activeOperation) throw Error(gitOperationAdvice(activeOperation));
    if (limitedCheckoutIndex(info.pluginRoot)) throw Error(limitedIndexAdvice);
    if (runGit(info.pluginRoot, ["status", "--porcelain", "--untracked-files=normal"], 5e3) || runGit(info.pluginRoot, ["rev-parse", "HEAD"], 5e3) !== info.localCommitSha || runGit(info.pluginRoot, ["rev-parse", "--abbrev-ref", "HEAD"], 5e3) !== info.localBranch || switching && readBranchHead() !== branchHead)
      throw Error("\u68C0\u6D4B\u540E\u672C\u5730\u5DE5\u4F5C\u533A\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u68C0\u67E5\u3002");
    switching ? branchHead === fetched ? runGit(info.pluginRoot, ["switch", "--no-guess", "--no-overwrite-ignore", "--", branch], 25e3) : branchHead ? runGit(info.pluginRoot, ["switch", "--no-overwrite-ignore", "--force-create", branch, fetched], 25e3) : runGit(info.pluginRoot, ["switch", "--no-overwrite-ignore", "--create", branch, fetched], 25e3) : branchHead && branchHead !== fetched && runGit(info.pluginRoot, ["merge", "--ff-only", "--no-overwrite-ignore", fetched], 25e3);
    let newVersion = validateExtractedPluginDir(info.pluginRoot), newSha = runGit(info.pluginRoot, ["rev-parse", "HEAD"], 5e3);
    if (newSha.toLowerCase() !== remoteCommitSha || newVersion !== check.remoteVersion)
      throw Error("\u66F4\u65B0\u540E\u672C\u5730\u63D0\u4EA4\u6216\u7248\u672C\u4E0E\u76EE\u6807\u4E0D\u4E00\u81F4\uFF0C\u8BF7\u6838\u5BF9\u5DE5\u4F5C\u533A\u3002");
    let now = (/* @__PURE__ */ new Date()).toISOString();
    return writeUpdateState(options.dataDir, {
      pluginRoot: info.pluginRoot,
      installedVersion: newVersion,
      installedCommitSha: newSha,
      lastCheckedAt: now,
      lastUpdatedAt: now
    }), {
      ok: !0,
      updated: !0,
      method: switching ? "git_branch_switch" : "git_fast_forward",
      requiresReload: !0,
      repository: check.repository,
      branch: check.branch,
      pluginRoot: info.pluginRoot,
      installMode: info.installMode,
      previousVersion: info.currentVersion,
      newVersion,
      previousSha: info.localCommitSha,
      newSha,
      newBuildKind: check.remoteBuildKind,
      message: `${updateLabel}\u5DF2\u5B8C\u6210\uFF0Corigin/${branch} \xB7 ${newVersion} (${newSha.slice(0, 7)})\u3002\u91CD\u8F7D Antigravity \u63D2\u4EF6\u6216\u91CD\u542F MCP \u670D\u52A1\u540E\u751F\u6548\u3002`
    };
  }
  let stageDir = fs12.mkdtempSync(path12.join(os3.tmpdir(), "agy-comfyui-update-")), keepStage = !1;
  try {
    let pinnedUrl = `${UPDATE_REPO_URL}/archive/${remoteCommitSha}.zip`;
    if (archiveUrl && archiveUrl !== DEFAULT_ARCHIVE_URL && archiveUrl !== pinnedUrl && !loopbackHost(new URL(archiveUrl).hostname))
      throw Error("\u66F4\u65B0\u5305\u5730\u5740\u5FC5\u987B\u6307\u5411\u5DF2\u6838\u5BF9\u7684\u63D0\u4EA4\u3002");
    let zipBuf = await fetchBoundedBuffer(archiveUrl && archiveUrl !== DEFAULT_ARCHIVE_URL ? archiveUrl : pinnedUrl, MAX_ARCHIVE_BYTES, ARCHIVE_TIMEOUT_MS);
    extractArchiveToStage(zipBuf, stageDir);
    let stagedVersion = validateExtractedPluginDir(stageDir);
    if (stagedVersion !== check.remoteVersion)
      throw new Error("\u4E0B\u8F7D\u5305\u7248\u672C\u4E0E\u672C\u6B21\u68C0\u67E5\u7684 plugin.json \u4E0D\u4E00\u81F4\uFF0C\u672A\u5B89\u88C5\u3002\u8BF7\u91CD\u65B0\u68C0\u67E5\u3002");
    if (compareSemver(stagedVersion, info.currentVersion) < 0)
      throw new Error(`\u8FDC\u7A0B\u5305\u7248\u672C (${stagedVersion}) \u4F4E\u4E8E\u5F53\u524D\u7248\u672C (${info.currentVersion})\uFF0C\u5DF2\u4E2D\u6B62\u3002`);
    if (atomicWriteJson(path12.join(stageDir, BUILD_ORIGIN), { version: stagedVersion, commit: remoteCommitSha, branch, dirty: !1 }), info.installMode === "managed") {
      let agyCli = findOfficialAgyCli(options.agyBin), oldManage = path12.join(info.pluginRoot, "scripts", "windows", "manage.mjs"), newManage = path12.join(stageDir, "scripts", "windows", "manage.mjs");
      for (let file2 of [oldManage, newManage])
        if (!fs12.lstatSync(file2, { throwIfNoEntry: !1 })?.isFile())
          throw Error("\u627E\u4E0D\u5230\u53D7\u7BA1\u5B89\u88C5\u811A\u672C\uFF0C\u672A\u5378\u8F7D\u6216\u66F4\u65B0\uFF1A" + file2);
      let sidecarFlag = info.receiptSidecar ? ["--with-sidecar"] : [], stageManualResult = (message) => {
        let updatesRoot = updateStorageOutsideInstall(root, options.dataDir ? path12.join(options.dataDir, "updates") : path12.join(os3.tmpdir(), "agy-comfyui-updates"));
        fs12.mkdirSync(updatesRoot, { recursive: !0 });
        let stagedPersistent = fs12.mkdtempSync(path12.join(updatesRoot, `update-${stagedVersion}-`));
        return fs12.cpSync(stageDir, stagedPersistent, { recursive: !0 }), keepStage = !1, {
          ok: !0,
          updated: !1,
          stagedForManualInstall: !0,
          stagedDir: stagedPersistent,
          method: "staged_manual",
          requiresReload: !1,
          repository: check.repository,
          branch: check.branch,
          pluginRoot: info.pluginRoot,
          installMode: info.installMode,
          previousVersion: info.currentVersion,
          newVersion: stagedVersion,
          previousSha: info.localCommitSha,
          newSha: check.remoteCommitSha,
          newBuildKind: check.remoteBuildKind,
          message: message + " \u5148\u5728\u5B89\u88C5\u76EE\u5F55\u4E4B\u5916\u4FEE\u6B63 CLI \u5E76\u9A8C\u8BC1\u5019\u9009\uFF1B\u4EC5\u9A8C\u8BC1\u6210\u529F\u540E\uFF0C\u5728\u8BE5\u76EE\u5F55\u5916\u8FD0\u884C\u539F\u63D2\u4EF6\u7684\u5E26\u63D0\u4EA4\u6821\u9A8C\u7684\u66F4\u65B0\u547D\u4EE4\u3002\u4E0D\u8981\u5148\u5378\u8F7D\uFF0C\u505C\u7528\u6216\u72B6\u6001\u4E0D\u660E\u65F6\u8BF7\u4FDD\u7559\u73B0\u6709\u5B89\u88C5\u3002",
          manualCommands: [
            `node ${commandPath(path12.join(stagedPersistent, "scripts", "windows", "manage.mjs"))} validate${info.receiptSidecar ? " --with-sidecar" : ""}`,
            ...buildManualCommands(info, branch, remoteCommitSha)
          ]
        };
      }, winProcessLocksRoot = process.platform === "win32" && isWithinDir(info.pluginRoot, process.cwd());
      if (agyCli && !winProcessLocksRoot && fs12.existsSync(oldManage) && fs12.existsSync(newManage)) {
        let extraEnv = {
          ...process.env,
          AGY_CLI: agyCli,
          PATH: `${path12.dirname(agyCli)}${path12.delimiter}${process.env.PATH || ""}`
        }, leaf = process.platform === "win32" ? "agy.exe" : "agy";
        if (path12.relative(agyCli, path12.join(path12.dirname(agyCli), leaf)) !== "") {
          let supportsPinnedCli = (manager) => {
            try {
              let reported = JSON.parse(execFileSync2(process.execPath, [manager, "cli-path"], {
                cwd: stageDir,
                env: extraEnv,
                encoding: "utf8",
                timeout: 1e4,
                windowsHide: !0,
                stdio: ["ignore", "pipe", "pipe"]
              }));
              return typeof reported?.path == "string" && path12.isAbsolute(reported.path) && path12.relative(agyCli, reported.path) === "";
            } catch {
              return !1;
            }
          };
          if (!supportsPinnedCli(oldManage) || !supportsPinnedCli(newManage))
            return stageManualResult("\u5F53\u524D\u6216\u76EE\u6807\u7248\u672C\u7684\u7BA1\u7406\u811A\u672C\u4E0D\u80FD\u786E\u8BA4 AGY_CLI \u6307\u5B9A\u7684\u975E\u6807\u51C6\u540D\u79F0\uFF1B\u672A\u5378\u8F7D\u3002\u8BF7\u5148\u786E\u4FDD\u7EC8\u7AEF PATH \u9009\u62E9\u7684\u662F\u540C\u4E00\u5B98\u65B9 CLI\uFF08agy \u6216 agy.exe\uFF09\uFF0C\u518D\u624B\u52A8\u5347\u7EA7\u3002");
        }
        execFileSync2(process.execPath, [newManage, "validate", ...sidecarFlag], {
          cwd: stageDir,
          env: extraEnv,
          encoding: "utf8",
          timeout: 45e3,
          windowsHide: !0
        });
        let checked = JSON.parse(execFileSync2(process.execPath, [oldManage, "inspect"], {
          cwd: stageDir,
          env: extraEnv,
          encoding: "utf8",
          timeout: 45e3,
          windowsHide: !0
        }));
        if (checked.installed !== !0 || checked.version !== info.currentVersion || checked.integrity !== "verified")
          throw Error("\u65E0\u6CD5\u6838\u9A8C\u5F53\u524D\u53D7\u7BA1\u7248\u672C\uFF0C\u672A\u5378\u8F7D\u3002");
        if (checked.pluginEnabled !== !0)
          throw Error("\u5F53\u524D\u63D2\u4EF6\u5DF2\u505C\u7528\u6216\u65E0\u6CD5\u786E\u8BA4\u542F\u7528\u72B6\u6001\uFF1B\u91CD\u88C5\u53EF\u80FD\u81EA\u52A8\u542F\u7528\uFF0C\u672A\u5378\u8F7D\u6216\u66F4\u65B0\u3002\u8981\u4FDD\u6301\u505C\u7528\u8BF7\u4FDD\u7559\u73B0\u6709\u5B89\u88C5\u3002");
        if (checked.canRequireEnabledForUninstall !== !0)
          throw Error("\u5F53\u524D\u7BA1\u7406\u811A\u672C\u4E0D\u80FD\u5728\u5378\u8F7D\u65F6\u590D\u6838\u63D2\u4EF6\u662F\u5426\u4ECD\u542F\u7528\uFF0C\u672A\u5378\u8F7D\u6216\u66F4\u65B0\u3002\u8BF7\u4FDD\u7559\u73B0\u6709\u5B89\u88C5\u3002");
        let updatesRoot = updateStorageOutsideInstall(root, path12.join(options.dataDir || path12.join(os3.homedir(), ".gemini", "agy-comfyui"), "updates")), common = { env: extraEnv, encoding: "utf8", timeout: 12e4, windowsHide: !0 }, fingerprint = (dir, rel) => {
          let file2 = path12.join(dir, rel);
          if (!fs12.lstatSync(file2, { throwIfNoEntry: !1 })?.isFile()) throw Error("\u672A\u627E\u5230\u9884\u671F\u7684\u5B89\u88C5\u6587\u4EF6\uFF1A" + rel);
          return createHash4("sha256").update(fs12.readFileSync(file2)).digest("hex");
        }, expectedRuntime = [
          ...REQUIRED_RUNTIME_FILES,
          BUILD_ORIGIN,
          "rules/AGENTS.md",
          "scripts/windows/manage.mjs",
          ...info.receiptSidecar ? ["sidecars/comfyui-watcher/sidecar.json"] : []
        ].map((rel) => [rel, fingerprint(stageDir, rel)]), backup = snapshotManagedInstall(info.pluginRoot, updatesRoot), backupInspect = () => JSON.parse(execFileSync2(
          process.execPath,
          [path12.join(backup, "scripts", "windows", "manage.mjs"), "inspect"],
          { ...common, cwd: stageDir }
        )), cleanupWarning = managedHandoff(backup, () => {
          execFileSync2(process.execPath, [oldManage, "uninstall", "--require-enabled"], { ...common, cwd: stageDir }), execFileSync2(process.execPath, [newManage, "install", ...sidecarFlag], { ...common, cwd: stageDir });
          let actual = backupInspect();
          if (actual.installed !== !0 || actual.integrity !== "verified" || actual.version !== stagedVersion || actual.hostRegistration !== "recognized" || actual.pluginEnabled !== !0 || actual.sidecarDefinition !== info.receiptSidecar || expectedRuntime.some(([rel, hash]) => fingerprint(info.pluginRoot, rel) !== hash))
            throw Error("\u53D7\u7BA1\u5B89\u88C5\u7684\u5BBF\u4E3B\u767B\u8BB0\u3001\u542F\u7528\u72B6\u6001\u6216\u8FD0\u884C\u6587\u4EF6\u4E0E\u76EE\u6807\u63D0\u4EA4\u4E0D\u4E00\u81F4\u3002");
        }, () => {
          let rows = JSON.parse(execFileSync2(agyCli, ["plugin", "list", "--json"], { ...common, cwd: stageDir }));
          return Array.isArray(rows) && !rows.some((row) => String(row?.name).toLowerCase() === UPDATE_REPO_NAME) && !fs12.lstatSync(info.pluginRoot, { throwIfNoEntry: !1 });
        }, () => {
          execFileSync2(agyCli, ["plugin", "install", backup], { ...common, cwd: stageDir });
          let restored = backupInspect(), receipt = "agy-comfyui.install-receipt.json";
          if (restored.version !== info.currentVersion || restored.installed !== !0 || restored.integrity !== "verified" || restored.pluginEnabled !== !0 || restored.sidecarDefinition !== info.receiptSidecar || fingerprint(info.pluginRoot, receipt) !== fingerprint(backup, receipt))
            throw Error("\u6CA1\u6709\u539F\u7248\u6062\u590D\u6210\u529F\u7684\u6536\u636E\u3002");
        }), now2 = (/* @__PURE__ */ new Date()).toISOString();
        return writeUpdateState(options.dataDir, {
          pluginRoot: info.pluginRoot,
          installedVersion: stagedVersion,
          installedCommitSha: check.remoteCommitSha,
          lastCheckedAt: now2,
          lastUpdatedAt: now2
        }), {
          ok: !0,
          updated: !0,
          method: "agy_managed_reinstall",
          requiresReload: !0,
          repository: check.repository,
          branch: check.branch,
          pluginRoot: info.pluginRoot,
          installMode: info.installMode,
          previousVersion: info.currentVersion,
          newVersion: stagedVersion,
          previousSha: info.localCommitSha,
          newSha: check.remoteCommitSha,
          newBuildKind: check.remoteBuildKind,
          message: `\u5DF2\u901A\u8FC7 agy \u5B8C\u6210${updateLabel}\uFF0C${branch} \xB7 ${stagedVersion}\u3002\u91CD\u8F7D Antigravity \u540E\u751F\u6548\u3002${cleanupWarning ?? ""}`
        };
      }
      return stageManualResult(
        winProcessLocksRoot ? "\u5F53\u524D MCP \u670D\u52A1\u8FD0\u884C\u76EE\u5F55\u4F4D\u4E8E\u63D2\u4EF6\u5B89\u88C5\u76EE\u5F55\u5185\uFF08Windows \u65E0\u6CD5\u5378\u8F7D\u81EA\u8EAB\u5DE5\u4F5C\u76EE\u5F55\uFF09\uFF1B\u5DF2\u51C6\u5907\u5019\u9009\u6587\u4EF6\uFF0C\u5C1A\u672A\u5B8C\u6210\u6B63\u5F0F\u5BBF\u4E3B\u9A8C\u8BC1\u3002" : !agyCli && (options.agyBin?.trim() || process.env.AGY_CLI?.trim()) ? "\u6307\u5B9A\u7684 AGY_CLI \u4E0D\u53EF\u7528\uFF0C\u672A\u56DE\u9000\u5230\u53E6\u4E00 CLI \u6216\u5378\u8F7D\uFF1B\u8BF7\u4FEE\u6B63\u8BE5\u8BBE\u7F6E\u540E\u518D\u5347\u7EA7\u3002" : "\u5F53\u524D\u4E3A\u53D7\u7BA1\u5B89\u88C5\u76EE\u5F55\uFF0C\u4E14 MCP \u8FD0\u884C\u73AF\u5883\u672A\u68C0\u6D4B\u5230 agy CLI\uFF1B\u5DF2\u51C6\u5907\u5019\u9009\u6587\u4EF6\uFF0C\u5C1A\u672A\u5B8C\u6210\u6B63\u5F0F\u5BBF\u4E3B\u9A8C\u8BC1\u3002"
      );
    }
    let sourceBundle = prepareBundleLayout(info.pluginRoot, stageDir), entriesToSync = [.../* @__PURE__ */ new Set([...MANAGED_SYNC_ENTRIES, ...sourceBundle ? sourceBundleRoots : []])];
    fs12.existsSync(path12.join(info.pluginRoot, "sidecars")) && entriesToSync.push("sidecars"), stageBundleChecksums(info.pluginRoot, stageDir, entriesToSync) && entriesToSync.push(BUNDLE_CHECKSUMS), swapBundleEntries(info.pluginRoot, stageDir, managedEntries, entriesToSync);
    let now = (/* @__PURE__ */ new Date()).toISOString();
    return writeUpdateState(options.dataDir, {
      pluginRoot: info.pluginRoot,
      installedVersion: stagedVersion,
      installedCommitSha: check.remoteCommitSha,
      lastCheckedAt: now,
      lastUpdatedAt: now
    }), {
      ok: !0,
      updated: !0,
      method: "github_main_archive",
      requiresReload: !0,
      repository: check.repository,
      branch: check.branch,
      pluginRoot: info.pluginRoot,
      installMode: info.installMode,
      previousVersion: info.currentVersion,
      newVersion: stagedVersion,
      previousSha: info.localCommitSha,
      newSha: check.remoteCommitSha,
      newBuildKind: check.remoteBuildKind,
      message: `${updateLabel}\u5DF2\u5B8C\u6210\uFF0C${branch} \xB7 ${stagedVersion} (${remoteCommitSha.slice(0, 7)})\u3002\u91CD\u8F7D Antigravity \u63D2\u4EF6\u540E\u751F\u6548\u3002${sourceBundle ? "\u5DF2\u540C\u6B65\u6E90\u7801\u4E0E\u9501\u6587\u4EF6\uFF1B\u518D\u6B21\u6784\u5EFA\u524D\u8BF7\u5728\u6E90\u7801\u76EE\u5F55\u8FD0\u884C npm ci\u3002" : ""}`
    };
  } finally {
    keepStage || fs12.rmSync(stageDir, { recursive: !0, force: !0 });
  }
}

// src/scoped/configure.ts
var usage = "node dist/scoped/configure.mjs --session <\u4F1A\u8BDD\u952E> [--bind-current | --new-project <\u5BBF\u4E3B\u914D\u7F6E\u7684\u9879\u76EEID> | --disable-notifications] [--output-dir <\u672C\u5730\u76EE\u5F55>] [--models-dir <\u672C\u5730\u76EE\u5F55>] [--workflows-dir <\u672C\u5730\u76EE\u5F55>] [--trust-node <\u5BA1\u6838\u8FC7\u7684\u672C\u673A\u81EA\u5B9A\u4E49\u8282\u70B9\u7C7B> | --untrust-node <\u7C7B\u540D>] [--revoke-output-dir] [--revoke-models-dir] [--revoke-workflows-dir]\uFF1B\u672C\u673A\u81EA\u5B9A\u4E49\u8282\u70B9\uFF1A--list-device-nodes | --trust-device-node <\u7C7B\u540D>... | --untrust-device-node <\u7C7B\u540D>... [--device-url <\u672C\u673A\u7AEF\u70B9>]\uFF1B\u68C0\u6D4B/\u66F4\u65B0\u4E3B\u5206\u652F\uFF1A--check-update | --update\uFF1B\u521B\u5EFA\u672C\u673A\u89C6\u56FE\u6062\u590D\u7801\uFF1A--new-view-code\uFF1B\u9ED8\u8BA4 Studio \u672C\u673A\u7528\u9014\u76EE\u5F55\uFF1A\u4E0D\u52A0 --session\uFF0C\u4F7F\u7528\u76F8\u540C\u7684 --output-dir / --models-dir / --workflows-dir \u6216 --revoke-*-dir\u3002\u9ED8\u8BA4 Studio \u901A\u77E5\uFF1A\u4E0D\u52A0 --session\uFF0C\u4F7F\u7528 --bind-current | --new-project <\u9879\u76EEID> | --disable-notifications", updateUsage = "node dist/scoped/configure.mjs --check-update [--branch <\u5206\u652F>] | --update [--branch <\u5206\u652F>] [--expected-commit <\u5B8C\u6574\u63D0\u4EA4 SHA>]";
async function main() {
  let argv = process.argv.slice(2);
  if (argv[0] === "--archive-outputs") {
    if (argv.length !== 2 || !["copy", "device"].includes(argv[1]))
      throw Error("\u7528\u6CD5\uFF1Anode dist/scoped/configure.mjs --archive-outputs copy|device");
    let settings = new PluginStore().updateSettings({ archiveOutputs: argv[1] === "copy" });
    console.log(JSON.stringify({ ok: !0, archiveOutputs: settings.archiveOutputs }));
    return;
  }
  if (argv.length === 1 && argv[0] === "--new-view-code") {
    console.log(
      JSON.stringify({ viewCode: fresh(), hint: "\u53EF\u9009\u7684\u672C\u673A\u89C6\u56FE\u6062\u590D\u7801\u3002\u59A5\u5584\u4FDD\u7BA1\uFF1B\u4E0D\u8981\u516C\u5F00\u6216\u8BB0\u5F55\u5230\u65E5\u5FD7\u3002" })
    );
    return;
  }
  if (argv[0] === "--check-update" || argv[0] === "--update") {
    let branch, expectedCommitSha;
    for (let i = 1; i < argv.length; i += 2) {
      let key = argv[i], value = argv[i + 1];
      if (!value || value.startsWith("--")) throw Error(updateUsage);
      if (key === "--branch" && branch === void 0) branch = value;
      else if (argv[0] === "--update" && key === "--expected-commit" && expectedCommitSha === void 0 && COMMIT_ID.test(value))
        expectedCommitSha = value;
      else throw Error(updateUsage);
    }
    let dataDir = resolveDataDir();
    if (argv[0] === "--check-update")
      console.log(JSON.stringify(await checkPluginUpdate({ dataDir, branch }), null, 2));
    else {
      let result2 = await applyPluginUpdate({ confirm: !0, dataDir, branch, expectedCommitSha });
      console.log(JSON.stringify(result2, null, 2)), result2.ok || (process.exitCode = 1);
    }
    return;
  }
  if (!argv.includes("--session") && argv[0] === "--list-device-nodes") {
    if (!(argv.length === 1 || argv.length === 3 && argv[1] === "--device-url" && argv[2] && !argv[2].startsWith("--")))
      throw Error(usage);
    console.log(JSON.stringify(await listNativeNodeGrants(argv[2])));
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
    let modeFlag = argv[0], trusted = modeFlag === "--trust-device-node" || modeFlag === "--trust-node", classes = [], deviceUrl;
    for (let i = 1; i < argv.length; i++) {
      let tok = argv[i];
      if (tok === "--device-url") {
        if (deviceUrl !== void 0 || !argv[i + 1] || argv[i + 1].startsWith("--")) throw Error(usage);
        deviceUrl = argv[++i];
      } else if (tok === modeFlag) {
        if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw Error(usage);
        classes.push(argv[++i]);
      } else {
        if (tok.startsWith("--"))
          throw Error(usage);
        classes.push(tok);
      }
    }
    if (!classes.length) throw Error(usage);
    if (classes.length === 1)
      await setNativeNodeTrust(classes[0], trusted, deviceUrl), console.log(JSON.stringify({ ok: !0, trusted }));
    else {
      let res = await setNativeNodeTrusts(classes, trusted, deviceUrl);
      console.log(JSON.stringify({ ok: !0, ...res }));
    }
    return;
  }
  if (!argv.length || argv.includes("--help")) {
    console.log(usage + `
` + updateUsage + `
\u539F\u751F\u8F93\u51FA\u526F\u672C\uFF1A--archive-outputs copy|device`);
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
        if (!path13.isAbsolute(d) || /^(?:\\\\|\/\/)/.test(d))
          throw Error("\u5FC5\u987B\u662F\u672C\u673A\u7EDD\u5BF9\u76EE\u5F55\uFF0C\u4E0D\u80FD\u662F\u7F51\u7EDC\u5171\u4EAB");
        let rp = await fs13.realpath(d);
        if (!(await fs13.stat(rp)).isDirectory()) throw Error("\u4E0D\u662F\u76EE\u5F55");
        o[field] = rp;
      }
    }
    if (args["--untrust-node"] && args["--trust-node"]) throw Error("\u540C\u4E00\u6B21\u8C03\u7528\u53EA\u9009\u62E9\u4FE1\u4EFB\u6216\u64A4\u9500\u4FE1\u4EFB\u3002");
    if (args["--untrust-node"] && (o.trustedClasses = (o.trustedClasses || []).filter((v) => v !== args["--untrust-node"])), args["--trust-node"]) {
      let n = String(args["--trust-node"]);
      if (!validOperatorNodeClass(n)) throw Error("\u8282\u70B9\u7C7B\u540D\u65E0\u6548");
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
