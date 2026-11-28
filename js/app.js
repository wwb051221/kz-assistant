/* ============================================================
   app.js — 数据接入 / 风格切换 / 设置 / 3D 模型导入
   数据源：War Thunder 官方本地接口 http://localhost:8111
   ============================================================ */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var qs = new URLSearchParams(location.search);

  var CFG = {
    api: qs.get('api') || localStorage.getItem('wt-panel-api') || 'http://localhost:8111',
    pollMs: 120,
    mock: qs.has('mock'),
    fixed: (function () {
      var f = qs.get('fixed');
      if (!f) return null;
      var a = f.split(',').map(parseFloat);
      return (a.length >= 2 && isFinite(a[0]) && isFinite(a[1])) ? a : null;
    })()
  };
  if (qs.get('api')) localStorage.setItem('wt-panel-api', CFG.api);

  /* ============================================================
     设置
     ============================================================ */
  var DEFAULTS = {
    theme: 'wide',
    modelYaw: 0,
    modelScale: 1,
    fpm: true,
    scale: true,
    modelFile: '',
    sensor: 'tgp',
    showModel: false,
    view: 'axes',
    maxThrust: 110,
    fAir: true, fGnd: true, fSur: true,
    rangeKm: 200,
    autoRange: true,
    thrustAuto: true,
    layout: 'auto',
    units: 'metric',
    lang: 'zh',
    ui: 'dark',
    pitchSign: 1,
    rollSign: 1
  };
  function loadSettings() {
    try {
      return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('wt-panel-settings') || '{}'));
    } catch (e) { return Object.assign({}, DEFAULTS); }
  }
  var settings = loadSettings();
  function saveSettings() {
    try { localStorage.setItem('wt-panel-settings', JSON.stringify(settings)); } catch (e) { }
  }
  if (qs.get('modelYaw')) settings.modelYaw = parseFloat(qs.get('modelYaw')) || 0;
  if (qs.get('modelScale')) settings.modelScale = parseFloat(qs.get('modelScale')) || 1;

  /* ============================================================
     目标值 / 显示值
     ============================================================ */
  var V = {
    ias: 0, tas: 0, alt: 0, vy: 0, mach: 0, aoa: 0, aos: 0, g: 1,
    fuel: 0, fuel0: 0, throttle: 0, oil: 0,
    rpm: [0, 0, 0, 0, 0, 0, 0, 0], thr: [0, 0, 0, 0, 0, 0, 0, 0], engCount: 1,
    pitch: 0, roll: 0, hdg: 0,
    gear: 0, gearPct: null, gearSrc: null, gears: null, flaps: 0, brake: 0,
    valid: false, type: '', attSrc: '', trk: -1, trkAt: 0, mock: false, contacts: []
  };
  var C = JSON.parse(JSON.stringify(V));

  /* ---------- 派生计算（全部基于 8111 公开数据） ---------- */
  var calc = { es: 0, ps: 0, omega: 0, radius: 0, accel: 0, burn: 0, endur: 0, range: 0, thrust: 0, est: false };
  var calcPrev = null;
  var G0 = 9.80665;

  /* ---------- 剩余油量对时间求导（最小二乘）----------
     用原始油量采样，不做平滑，避免滞后；窗口 4~20 秒 */
  var fuelHist = [];
  var lastFuelPush = 0;

  function pushFuel(now, f) {
    if (!(f > 1)) return;
    if (now - lastFuelPush < 250) return;
    lastFuelPush = now;
    fuelHist.push({ t: now, f: f });
    while (fuelHist.length && now - fuelHist[0].t > 20000) fuelHist.shift();
    if (fuelHist.length > 90) fuelHist.shift();
  }

  function fuelRate() {
    var n = fuelHist.length;
    if (n < 4) return 0;
    var t0 = fuelHist[0].t;
    var span = (fuelHist[n - 1].t - t0) / 1000;
    if (span < 4) return 0;                       // 至少 4 秒跨度

    var sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (var i = 0; i < n; i++) {
      var x = (fuelHist[i].t - t0) / 1000;
      var y = fuelHist[i].f;
      sx += x; sy += y; sxx += x * x; sxy += x * y;
    }
    var den = n * sxx - sx * sx;
    if (Math.abs(den) < 1e-6) return 0;
    var slope = (n * sxy - sx * sy) / den;        // kg/s（负值=在减少）
    var rate = -slope * 60;                       // kg/min（正值=消耗）
    if (rate < 0.02) return 0;                    // 基本没消耗
    return rate;
  }

  function updateCalc(C, V) {
    var v = C.tas / 3.6;                          // m/s
    var es = C.alt + (v * v) / (2 * G0);          // 比能量 (m)
    var n = Math.max(0.05, C.g);

    var q = Math.sqrt(Math.max(0, n * n - 1));
    calc.omega = (G0 * q / Math.max(5, v)) * 57.29578;
    calc.radius = q > 0.01 ? (v * v) / (G0 * q) : 0;

    var now = performance.now();
    if (!calcPrev) {
      calcPrev = { t: now, v: v, es: es };
    } else {
      var dt = (now - calcPrev.t) / 1000;
      if (dt >= 0.25 && dt < 6) {
        var accel = (v - calcPrev.v) / dt;
        calc.accel = calc.accel * 0.55 + accel * 0.45;
        var psNew = (es - calcPrev.es) / dt;
        calc.ps = calc.ps * 0.55 + psNew * 0.45;
        calcPrev = { t: now, v: v, es: es };
      }
    }

    calc.es = es;
    var MT = settings.maxThrust || 110;
    var thr = C.throttle || 0;
    var engN = Math.max(1, Math.min(8, C.engCount || 1));
    calc.thrust = Math.round(thr / 100 * MT * (thr > 100.5 ? 1.15 : 1));

    // 油量求导（用未平滑的原始值，避免滞后）→ 续航 / 航程
    var fuelRaw = (V && typeof V.fuel === 'number') ? V.fuel : C.fuel;
    pushFuel(now, fuelRaw);
    calc.burn = fuelRate();
    calc.est = false;
    calc.endur = (calc.burn > 0.02 && fuelRaw > 1) ? (fuelRaw / calc.burn) : 0;
    calc.range = calc.endur > 0 ? (calc.endur / 60 * C.tas) : 0;

    calc.fuel = fuelRaw; calc.engN = engN;
    if (window.KZ) KZ.calc = calc;
  }

  var themeApi = null;
  var attScope = null;
  var bankScale = null;
  var connected = false;
  var failStreak = 0;
  var firstOkAt = 0;
  var lastIndAt = 0;
  var serverOk = false;
  var started = 0;

  /* ============================================================
     工具
     ============================================================ */
  function n(v, d) { var x = parseFloat(v); return isFinite(x) ? x : d; }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function lerp(a, b, k) { return a + (b - a) * k; }
  function wrap180(d) { return ((d + 180) % 360 + 360) % 360 - 180; }

  var toastTimer = null;
  function toast(msg, ms) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, ms || 1800);
  }

  /* ============================================================
     8111 解析
     ============================================================ */
  function applyState(s) {
    var valid = s && s.valid !== false && typeof s['IAS, km/h'] !== 'undefined';
    if (!valid) { V.valid = false; return false; }
    V.valid = true;
    V.ias = n(s['IAS, km/h'], 0);
    V.tas = n(s['TAS, km/h'], V.ias);
    V.alt = n(s['H, m'], 0);
    V.vy = n(s['Vy, m/s'], 0);
    V.mach = n(s['M'], 0);
    V.aoa = n(s['AoA, deg'], 0);
    V.aos = n(s['AoS, deg'], 0);
    V.g = n(s['Ny'], 1);
    if (typeof s['gear, %'] !== 'undefined') V.gearPct = n(s['gear, %'], 0);
    V.fuel = n(s['Mfuel, kg'], 0);
    V.fuel0 = n(s['Mfuel0, kg'], 0) || V.fuel0;

    V.rpm = [0, 0, 0, 0, 0, 0, 0, 0];
    V.thr = [0, 0, 0, 0, 0, 0, 0, 0];
    var cnt = 0;
    for (var i = 1; i <= 8; i++) {
      var hasRpm = typeof s['RPM ' + i] !== 'undefined';
      var hasThr = typeof s['throttle ' + i + ', %'] !== 'undefined';
      if (hasRpm || hasThr) {
        V.rpm[i - 1] = n(s['RPM ' + i], 0);
        V.thr[i - 1] = n(s['throttle ' + i + ', %'], n(s['throttle 1, %'], 0));
        cnt++;
      }
    }
    V.engCount = Math.max(1, cnt);
    V.throttle = n(s['throttle 1, %'], 0);
    V.oil = n(s['oil temp 1, C'], n(s['water temp 1, C'], 0));

    if (!lastIndAt || performance.now() - lastIndAt > 1500) {
      var vMs0 = Math.max(1, V.tas / 3.6);
      var gam = Math.asin(clamp(V.vy / vMs0, -1, 1)) * 180 / Math.PI;
      V.pitch = gam + V.aoa;
      V.attSrc = 'EST';
    }
    return true;
  }

  function applyIndicators(ind) {
    if (!ind || ind.valid === false) return false;
    lastIndAt = performance.now();

    if (typeof ind.compass !== 'undefined') V.hdg = ((n(ind.compass, V.hdg) % 360) + 360) % 360;
    // 起落架：indicators 的 gears 优先，缺失时用 /state 的 gear, %
    if (typeof ind.gears !== 'undefined' && ind.gears !== null) {
      V.gear = n(ind.gears, 0);
      V.gearSrc = 'IND';
    } else if (typeof V.gearPct === 'number') {
      V.gear = V.gearPct;
      V.gearSrc = 'STATE';
    }
    var gs = [];
    for (var gi = 1; gi <= 4; gi++) {
      if (typeof ind['gears' + gi] !== 'undefined') gs.push(n(ind['gears' + gi], 0));
    }
    if (!gs.length) {
      for (var gj = 0; gj <= 2; gj++) {
        if (typeof ind['gears' + gj] !== 'undefined') gs.push(n(ind['gears' + gj], 0));
      }
    }
    V.gears = gs.length ? gs : null;   // 本轮没给就清掉，避免显示上一架飞机的状态
    if (typeof ind.flaps !== 'undefined') V.flaps = n(ind.flaps, 0);
    if (typeof ind.airbrake_indicator !== 'undefined') V.brake = n(ind.airbrake_indicator, 0);
    if (typeof ind.g_meter !== 'undefined' && !V.g) V.g = n(ind.g_meter, 1);
    if (typeof ind.type === 'string' && ind.type) {
      if (ind.type !== V.type) {
        V.type = ind.type;
        V.gears = null;
        V.gearSrc = null;
        if (typeof V.gearPct === 'number') V.gear = V.gearPct;
        if (settings.thrustAuto !== false) {
          var tv0 = lookupThrust(V.type);
          if (tv0 && Math.abs(tv0 - settings.maxThrust) > 0.5) {
            settings.maxThrust = tv0;
            saveSettings();
            var sl = document.getElementById('maxThrust'), lb = document.getElementById('maxThrustV');
            if (sl) sl.value = tv0;
            if (lb) lb.textContent = tv0 + ' kN';
          }
        }
      }
    }

    var hp = ind.aviahorizon_pitch, hr = ind.aviahorizon_roll, bk = ind.bank;
    if (typeof hp !== 'undefined' && typeof hr !== 'undefined' && hp !== null && hr !== null) {
      V.pitch = settings.pitchSign * n(hp, 0);
      V.roll = settings.rollSign * (typeof bk !== 'undefined' ? n(bk, 0) : -n(hr, 0));
      V.attSrc = 'GAME';
    } else {
      var vMs = Math.max(1, V.tas / 3.6);
      var gamma = Math.asin(clamp(V.vy / vMs, -1, 1)) * 180 / Math.PI;
      V.pitch = gamma + V.aoa * Math.cos(V.roll * Math.PI / 180);
      var omega = n(ind.turn, 0);
      V.roll = clamp(Math.atan(omega * Math.PI / 180 * vMs / 9.81) * 180 / Math.PI, -75, 75);
      V.attSrc = 'EST';
    }
    return true;
  }

  /* 地面航迹（地图坐标推算） */
  var lastSelf = null;
  /* ---------- 地图对象：自机航迹 + 已点亮目标 ---------- */
  var GRID = null;

  function fetchGrid() {
    fetchJson('/map_info.json').then(function (g) {
      if (g && g.grid_size && g.grid_size.length >= 2) GRID = g.grid_size;
    }).catch(function () { });
  }

  function isEnemyColor(c) {
    if (!c || c.charAt(0) !== '#' || c.length < 7) return false;
    var r = parseInt(c.substr(1, 2), 16), g = parseInt(c.substr(3, 2), 16), b = parseInt(c.substr(5, 2), 16);
    return r > 180 && g < 120 && b < 120;
  }

  /* 地图比例自标定：用「2 秒位移 + 真空速」反推 米/归一化单位 */
  var mapScale = 0;          // 米 / 归一化单位（0 = 未标定）
  var mapScaleN = 0;
  var calPrev = null;

  /* ============================================================
     地图方位约定自标定
     map_obj 的 x/y 轴向不明确，可能是正常/镜像/交换。
     用「自机位移方向 vs 罗盘航向」在 4 种候选变换里选误差最小的那个。
       0:  ang          1: 360-ang        2: 180-ang        3: 180+ang
     ============================================================ */
  var convErr = [0, 0, 0, 0], convN = [0, 0, 0, 0], convPick = 0;

  function wrap180(a) { return ((a + 540) % 360) - 180; }

  function mapAngle(dx, dy) {
    return ((Math.atan2(dx, -dy) * 180 / Math.PI) + 360) % 360;
  }

  function learnMapConv(ddx, ddy) {
    if (!(V.tas > 80)) return;
    var a = mapAngle(ddx, ddy);
    var cand = [a, (360 - a) % 360, (180 - a + 360) % 360, (180 + a) % 360];
    var hdg = V.hdg;
    for (var i = 0; i < 4; i++) {
      var e = wrap180(cand[i] - hdg);
      convErr[i] += e * e;
      convN[i]++;
    }
    if (convN[0] > 6) {
      var best = 0;
      for (var k = 1; k < 4; k++) if (convErr[k] < convErr[best]) best = k;
      convPick = best;
      if (window.KZ) KZ.mapConv = best;
    }
  }

  function convAngle(a) {
    if (convPick === 1) return (360 - a) % 360;
    if (convPick === 2) return (180 - a + 360) % 360;
    if (convPick === 3) return (180 + a) % 360;
    return a;
  }

  function calibrateScale(self, now, tasKmh) {
    if (!(tasKmh > 60)) { calPrev = null; return; }       // 太慢不计
    if (!calPrev) { calPrev = { x: self.x, y: self.y, t: now }; return; }

    var span = now - calPrev.t;
    if (span < 1800) return;                              // 累积到 ~2 秒
    if (span > 5000) { calPrev = { x: self.x, y: self.y, t: now }; return; }

    var dnx = self.x - calPrev.x, dny = self.y - calPrev.y;
    var dn = Math.sqrt(dnx * dnx + dny * dny);
    calPrev = { x: self.x, y: self.y, t: now };
    if (dn < 1e-4) return;

    var meters = (tasKmh / 3.6) * (span / 1000);
    var sc = meters / dn;
    if (!(sc > 100 && sc < 5e6)) return;                  // 离谱值丢弃
    mapScale = mapScale > 0 ? (mapScale * 0.8 + sc * 0.2) : sc;
    mapScaleN++;
    if (window.KZ) KZ.mapScale = mapScale;
  }

  function autoPickRange(out) {
    if (!settings.autoRange) return;
    var maxD = 0;
    for (var mi = 0; mi < out.length; mi++) if (out[mi].dist > maxD) maxD = out[mi].dist;
    var opts = [15, 25, 50, 75, 100, 150, 200, 400];
    var want = maxD > 0 ? maxD / 1000 * 1.25 : 15;
    var pick2 = 400;
    for (var oi = 0; oi < opts.length; oi++) { if (opts[oi] >= want) { pick2 = opts[oi]; break; } }
    if (pick2 !== settings.rangeKm) {
      settings.rangeKm = pick2;
      if (window.KZ) KZ.rangeKm = pick2;
      markSeg('setRange', 'auto', 'data-v');
    }
  }

  function applyMap(list) {
    if (!Array.isArray(list)) return;

    var self = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].icon === 'Player') { self = list[i]; break; }
    }
    if (!self || typeof self.x !== 'number') return;

    var now = performance.now();
    if (lastSelf && now - lastSelf.t > 300) {
      var ddx = self.x - lastSelf.x, ddy = self.y - lastSelf.y;
      if (Math.sqrt(ddx * ddx + ddy * ddy) > 2e-5) {
        V.trk = ((Math.atan2(ddx, -ddy) * 180 / Math.PI) + 360) % 360;
        V.trkAt = now;
        learnMapConv(ddx, ddy);
      }
    }
    lastSelf = { x: self.x, y: self.y, t: now };
    calibrateScale(self, now, V.tas);

    // 已点亮目标（游戏地图本身给的就是点亮过的）
    var W = mapScale > 0 ? mapScale : (GRID ? GRID[0] : 131072);
    var H = mapScale > 0 ? mapScale : (GRID ? GRID[1] : 131072);
    var out = [];
    for (var k = 0; k < list.length; k++) {
      var o = list[k];
      if (!o || o === self || typeof o.x !== 'number' || typeof o.y !== 'number') continue;
      var _icRaw = String(o.icon || '');
      var _isBase = /^respawn_base_/i.test(_icRaw);
      if (!isEnemyColor(o.color) && !_isBase) continue;
      var dxm = (o.x - self.x) * W;
      var dym = (o.y - self.y) * H;
      var dist = Math.sqrt(dxm * dxm + dym * dym);
      // 注意：地图 y 轴向下，与罗盘航向差 180°，必须用 -dym（与 TRK 同约定）
      var brg = convAngle(mapAngle(dxm, dym));
      // 先按图标判定类别（比 type 可靠），再退回 type
      var ic0 = String(o.icon || '');
      var ty0 = String(o.type || '');
      var kind = 'AIR';
      if (/ship|boat|frigate|destroyer|cruiser|submarine|carrier|landing/i.test(ic0)) kind = 'SUR';
      else if (/tank|spaa|sam\b|artillery|pillow|pillbox|aaa|howitzer|truck|car\b|ifv|apc|machine_gun/i.test(ic0)) kind = 'GND';
      else if (/fighter|bomber|attack|assault|interceptor|uav|heli|torpedo/i.test(ic0)) kind = 'AIR';
      else if (/missile|bomb/i.test(ic0) && !/destroyer|frigate|boat|ship/i.test(ic0)) kind = 'MSL';
      var ic = String(o.icon || '');
      // 导弹要排除 MissileDestroyer（那是军舰）
      if (/^missile/i.test(ic) && !/destroyer|frigate|boat|ship/i.test(ic)) kind = 'MSL';
      else if (/missile/i.test(String(o.type || ''))) kind = 'MSL';
      else if (ty0 === 'ground_model') kind = 'GND';
      else if (ty0 === 'ship_model' || ty0 === 'ship') kind = 'SUR';
      else if (ty0 === 'airfield' || ty0 === 'bombing_point' || ty0 === 'defending_point') kind = 'GND';
      if (_isBase) kind = 'BASE';
      var dir = 0;
      if (typeof o.dx === 'number' && typeof o.dy === 'number' && (o.dx || o.dy)) {
        dir = convAngle(mapAngle(o.dx, o.dy));
      }
      // 过滤：默认只看飞机/导弹，地面与水面可各自开启；重生点始终显示
      if ((kind === 'AIR' || kind === 'MSL') && !settings.fAir) continue;
      if (kind === 'GND' && !settings.fGnd) continue;
      if (kind === 'SUR' && !settings.fSur) continue;

      var baseType = _isBase ? _icRaw.replace(/^respawn_base_/i, '').toLowerCase() : '';
      var BASE_COL = { fighter: '#5ad7ff', bomber: '#ffd75a', tank: '#b98cff' };
      out.push({ brg: brg, dist: dist, kind: kind, icon: o.icon || '', type: o.type, dir: dir,
                 est: !(mapScale > 0), base: baseType,
                 col: kind === 'BASE' ? (BASE_COL[baseType] || '#cfd8dc') : '' });
    }
    var PRI = { MSL: 0, AIR: 1, GND: 2, SUR: 3, BASE: 4 };
    out.sort(function (a, b) {
      var pa = PRI[a.kind], pb = PRI[b.kind];
      if (pa !== pb) return pa - pb;
      return a.dist - b.dist;
    });
    V.contacts = out.slice(0, 6);
  }

  /* ============================================================
     轮询
     ============================================================ */
  function fetchJson(path, timeout) {
    var ctl = new AbortController();
    var tid = setTimeout(function () { ctl.abort(); }, timeout || 900);
    return fetch(CFG.api + path, { cache: 'no-store', signal: ctl.signal })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .finally(function () { clearTimeout(tid); });
  }

  function setLink(ok, text) {
    connected = ok;
    $('linkDot').className = 'dot ' + (ok ? 'ok' : 'bad');
    $('linkText').textContent = text;
  }

  function poll() {
    if (CFG.mock) return;
    var reached = false;
    Promise.all([
      fetchJson('/state').then(function (s) { reached = true; serverOk = true; return applyState(s); }).catch(function () { return false; }),
      fetchJson('/indicators').then(function (s) { reached = true; serverOk = true; return applyIndicators(s); }).catch(function () { return false; })
    ]).then(function () {
      if (reached) {
        failStreak = 0;
        if (!firstOkAt) firstOkAt = performance.now();
        setLink(true, V.valid ? 'LINK 8111' : 'HANGAR · 未上机');
      } else {
        failStreak++;
        if (failStreak > 2) setLink(false, 'NO LINK · 启动游戏');
      }
    });
  }

  function pollMap() {
    if (CFG.mock) return;
    fetchJson('/map_obj.json').then(applyMap).catch(function () { });
  }

  /* ============================================================
     演示数据
     ============================================================ */
  var mockT = 0;
  function mockTick(dt) {
    mockT += dt;
    var t = mockT;
    V.mock = true;
    V.valid = true;
    V.type = 'demo_f16';
    V.hdg = (t * 6) % 360;
    V.roll = 34 * Math.sin(t * 0.32) + 8 * Math.sin(t * 1.7);
    V.pitch = 5 + 7 * Math.sin(t * 0.21);
    V.ias = 640 + 120 * Math.sin(t * 0.18);
    V.tas = V.ias * 1.12;
    V.alt = 3600 + 900 * Math.sin(t * 0.11);
    V.vy = clamp(900 * 0.11 * Math.cos(t * 0.11) / 2.2, -25, 25);
    V.mach = V.tas / 1225;
    V.aoa = 2.5 + 2 * Math.sin(t * 0.5);
    V.aos = 1.2 * Math.sin(t * 0.9);
    V.g = 1 + 0.9 * Math.sin(t * 0.44) + Math.abs(V.roll) / 60;
    if (V.fuel0 === 0) { V.fuel0 = 4800; V.fuel = 4800; }
    V.fuel = Math.max(0, V.fuel - dt * 1.1);
    V.rpm = [2760 + 40 * Math.sin(t), 2740 + 40 * Math.cos(t), 0];
    V.engCount = 2;
    V.thr = [100, 100, 0, 0, 0, 0, 0, 0];
    // mock 敌情：可用 ?contacts=5,30,60 覆盖（单位 km），便于验证超量程表现
    var _cq = (qs.get('contacts') || '').split(',').filter(function (x) { return x !== ''; });
    if (_cq.length) {
      V.contacts = _cq.map(function (v, i) {
        var kinds = ['AIR', 'GND', 'SUR', 'AIR', 'GND', 'MSL'];
        var kk2 = kinds[i % kinds.length];
        return { brg: (i * 47) % 360, dist: (parseFloat(v) || 5) * 1000, kind: kk2,
                 icon: kk2 === 'GND' ? 'MediumTank' : (kk2 === 'SUR' ? 'Boat' : (kk2 === 'MSL' ? 'missile' : 'Fighter')),
                 dir: ((i * 47) + 30) % 360, est: false };
      });
      autoPickRange(V.contacts);
    } else {
    V.contacts = [
      { brg: 20, dist: 3200, kind: 'AIR', icon: 'Fighter', dir: 30, est: false },
      { brg: 35, dist: 4800, kind: 'AIR', icon: 'Bomber', dir: 40, est: false },
      { brg: 12, dist: 900, kind: 'MSL', icon: 'missile', dir: 15, est: false },
      { brg: 200, dist: 8200, kind: 'AIR', icon: 'Fighter', dir: 210, est: false }
    ];
    }
    V.throttle = 92 + 8 * Math.sin(t * 0.9);
    V.oil = 68 + 4 * Math.sin(t * 0.13);
    V.gear = 0; V.flaps = 0; V.brake = 0;
    V.trk = (V.hdg + 2.5) % 360; V.trkAt = performance.now();
    V.attSrc = 'DEMO';
  }

  /* ============================================================
     3D 模型
     ============================================================ */
  var modelBlobUrl = null;
  var modelLabel = '内置机模';

  function setModelLabel(txt) {
    modelLabel = txt;
    $('modelName').textContent = txt;
    $('modelTag').textContent = 'MODEL · ' + (txt === '内置机模' ? 'BUILT-IN' : txt.toUpperCase());
  }

  function loadModelUrl(url, label) {
    Attitude3D.loadModel(url, function (name) {
      setModelLabel(label || name);
      toast('已加载 3D 模型：' + (label || name), 2500);
    });
  }

  function initModel() {
    if (qs.get('model')) { loadModelUrl(qs.get('model')); return; }

    fetch('models/manifest.json', { cache: 'no-store' }).then(function (r) {
      return r.ok ? r.json() : [];
    }).then(function (list) {
      var sel = $('modelSelect');
      if (sel && Array.isArray(list)) {
        list.forEach(function (m) {
          var o = document.createElement('option');
          o.value = m.file; o.textContent = m.name;
          sel.appendChild(o);
        });
      }
      var pick = settings.modelFile;
      if (!pick && list && list.length) pick = list[0].file;
      if (pick) {
        loadModelUrl(pick);
        if (sel) sel.value = pick;
      } else {
        fetch('models/aircraft.glb', { method: 'HEAD' }).then(function (r2) {
          if (r2.ok) loadModelUrl('models/aircraft.glb');
        }).catch(function () { });
      }
    }).catch(function () { });
  }

  function applySensor(mode) {
    settings.sensor = mode;
    saveSettings();
    var v = $('view3d');
    v.className = v.className.replace(/\bsensor-\w+/g, '').trim();
    v.classList.add('sensor-' + mode);
    markSeg('setSensor', mode, 'data-v');
  }

  function applyModelTransform() {
    Attitude3D.setTransform(settings.modelYaw, settings.modelScale);
    applySensor(settings.sensor || 'tgp');
  }

  /* ============================================================
     设置面板
     ============================================================ */
  function openSettings(open) {
    $('settings').classList.toggle('hidden', !open);
    if (open) syncSettingsUi();
  }

  function markSeg(containerId, value, attr) {
    var box = $(containerId);
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('button'), function (b) {
      b.classList.toggle('on', b.getAttribute(attr || 'data-v') === String(value));
    });
  }

  function syncSettingsUi() {
    markSeg('setTheme', settings.theme, 'data-v');
    $('modelYaw').value = settings.modelYaw;
    $('modelYawV').textContent = Math.round(settings.modelYaw) + '°';
    $('modelScale').value = settings.modelScale;
    $('modelScaleV').textContent = settings.modelScale.toFixed(2) + '×';
    markSeg('setSensor', settings.sensor || 'tgp', 'data-v');
    markSeg('setLayout', settings.layout || 'auto', 'data-v');
    markSeg('setModel3D', settings.view || 'axes', 'data-v');
    markSeg('setRange', settings.autoRange ? 'auto' : String(settings.rangeKm || 200), 'data-v');
    if (window.KZ) KZ.rangeKm = settings.rangeKm || 200;
    ['fAir', 'fGnd', 'fSur'].forEach(function (k) {
      var v = (k === 'fAir') ? 'air' : (k === 'fGnd' ? 'gnd' : 'sur');
      var btn = document.querySelector('#setFilter button[data-v="' + v + '"]');
      if (btn) btn.classList.toggle('on', !!settings[k]);
    });
    if ($('maxThrust')) $('maxThrust').value = settings.maxThrust || 110;
    if ($('maxThrustV')) $('maxThrustV').textContent = Math.round(settings.maxThrust || 110) + ' kN';
    markSeg('setThrustAuto', settings.thrustAuto === false ? 'manual' : 'auto', 'data-v');
    markSeg('setUnits', settings.units || 'metric', 'data-v');
    markSeg('setLang', settings.lang || 'zh', 'data-v');
    markSeg('setUi', settings.ui || 'dark', 'data-v');
    $('btnScale').classList.toggle('on', !!settings.scale);
    $('modelName').textContent = modelLabel;
  }

  function bindSettings() {
    $('btnSet').addEventListener('click', function () { openSettings(true); });
    $('setClose').addEventListener('click', function () { openSettings(false); });
    $('setOk').addEventListener('click', function () { openSettings(false); });

    $('setTheme').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (!b || !b.dataset.v) return;
      applyTheme(b.dataset.v);
      markSeg('setTheme', b.dataset.v, 'data-v');
    });

    $('modelSelect').addEventListener('change', function (e) {
      if (!e.target.value) return;
      settings.modelFile = e.target.value;
      saveSettings();
      loadModelUrl(e.target.value);
    });
    $('setLayout').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (b && b.dataset.v) { applyLayoutMode(b.dataset.v); markSeg('setLayout', b.dataset.v, 'data-v'); }
    });
    $('btnResetView').addEventListener('click', function () {
      if (Attitude3D.resetView) Attitude3D.resetView();
    });
    $('btnResetModel').addEventListener('click', function () {
      settings.modelYaw = 0; settings.modelScale = 1;
      if (Attitude3D.applyUserTransform) Attitude3D.applyUserTransform();
      saveSettings(); syncSettingsUi();
    });
    $('setRange').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (!b || !b.dataset.v) return;
      if (b.dataset.v === 'auto') {
        settings.autoRange = true;
        markSeg('setRange', 'auto', 'data-v');
      } else {
        settings.autoRange = false;
        settings.rangeKm = parseInt(b.dataset.v, 10) || 200;
        if (window.KZ) KZ.rangeKm = settings.rangeKm;
        markSeg('setRange', b.dataset.v, 'data-v');
      }
      saveSettings();
    });
    $('setFilter').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (!b || !b.dataset.v) return;
      var key = b.dataset.v === 'air' ? 'fAir' : (b.dataset.v === 'gnd' ? 'fGnd' : 'fSur');
      settings[key] = !settings[key];
      b.classList.toggle('on', settings[key]);
      saveSettings();
    });
    $('maxThrust').addEventListener('input', function () {
      settings.maxThrust = parseFloat(this.value) || 110;
      settings.thrustAuto = false;
      $('maxThrustV').textContent = Math.round(settings.maxThrust) + ' kN';
      markSeg('setThrustAuto', 'manual', 'data-v');
      saveSettings();
    });
    $('setThrustAuto').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (!b || !b.dataset.v) return;
      settings.thrustAuto = (b.dataset.v === 'auto');
      if (settings.thrustAuto) {
        var tv = lookupThrust(V.type);
        if (tv) {
          settings.maxThrust = tv;
          $('maxThrust').value = tv;
          $('maxThrustV').textContent = tv + ' kN';
        }
      }
      markSeg('setThrustAuto', b.dataset.v, 'data-v');
      saveSettings();
    });
    $('setModel3D').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (b && b.dataset.v) applyModelView(b.dataset.v);
    });
    $('setUnits').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (b && b.dataset.v) { applyUnits(b.dataset.v); markSeg('setUnits', b.dataset.v, 'data-v'); }
    });
    $('setLang').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (b && b.dataset.v) { applyLang(b.dataset.v); markSeg('setLang', b.dataset.v, 'data-v'); }
    });
    $('setUi').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (b && b.dataset.v) { applyUiMode(b.dataset.v); markSeg('setUi', b.dataset.v, 'data-v'); }
    });
    $('setSensor').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (b && b.dataset.v) applySensor(b.dataset.v);
    });
    $('btnModel').addEventListener('click', function () { $('fileModel').click(); });
    $('fileModel').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      if (modelBlobUrl) URL.revokeObjectURL(modelBlobUrl);
      modelBlobUrl = URL.createObjectURL(f);
      loadModelUrl(modelBlobUrl, f.name);
    });

    $('modelYaw').addEventListener('input', function (e) {
      settings.modelYaw = parseFloat(e.target.value) || 0;
      $('modelYawV').textContent = Math.round(settings.modelYaw) + '°';
      applyModelTransform();
      saveSettings();
    });
    $('modelScale').addEventListener('input', function (e) {
      settings.modelScale = parseFloat(e.target.value) || 1;
      $('modelScaleV').textContent = settings.modelScale.toFixed(2) + '×';
      applyModelTransform();
      saveSettings();
    });

    $('btnFlipPitch').addEventListener('click', function () {
      settings.pitchSign *= -1; saveSettings();
      toast('俯仰方向：' + (settings.pitchSign > 0 ? '默认' : '反向'));
    });
    $('btnFlipRoll').addEventListener('click', function () {
      settings.rollSign *= -1; saveSettings();
      toast('坡度方向：' + (settings.rollSign > 0 ? '默认' : '反向'));
    });

    $('btnScale').addEventListener('click', function () {
      settings.scale = !settings.scale; saveSettings();
      $('bankScaleBox').style.display = settings.scale ? '' : 'none';
      $('btnScale').classList.toggle('on', settings.scale);
    });
  }

  /* ============================================================
     风格
     ============================================================ */
  /* 各机型单发最大推力（kN，加力状态近似值）；按 type 前缀匹配 */
  var THRUST_DB = {
    b_52: 76, b_29: 22, b_17: 18, tu_4: 22, tu_95: 18, tu_16: 85, tu_22: 127, tu_160: 137,
    f_14: 93, f_15: 106, f_16: 76, f_18: 98, f_22: 156, f_35: 125, f_4: 79, f_5: 50, f_8: 76,
    su_27: 122, su_30: 122, su_33: 122, su_34: 122, su_35: 142, su_25: 44, su_24: 110,
    j_11: 125, j_16: 125, j_10: 132, j_8: 125, jh_7: 100, j_7: 60,
    mig_21: 68, mig_23: 100, mig_29: 81, mig_31: 122, mig_25: 90, mig_19: 75,
    a_10: 40, a_4: 41, av_8: 96, harrier: 96,
    il_28: 26, he_111: 12, ju_88: 12, do_217: 12, bf_109: 14, fw_190: 15,
    p_51: 15, p_47: 17, p_38: 13, a6m: 10, spitfire: 14, hurricane: 12, typhoon: 16
  };
  /* 机型对照表：type → 显示名（本机） */
  var MODEL_NAMES = {
    // 喷气/现代（中美俄欧）
    j_7: '歼-7', j_8: '歼-8', j_10: '歼-10', j_11: '歼-11', j_16: '歼-16', j_20: '歼-20',
    jh_7: '歼轰-7', h_6: '轰-6',
    f_4: 'F-4', f_5: 'F-5', f_8: 'F-8', f_14: 'F-14', f_15: 'F-15', f_16: 'F-16',
    f_18: 'F/A-18', f_22: 'F-22', f_35: 'F-35', a_4: 'A-4', a_6: 'A-6', a_7: 'A-7', a_10: 'A-10',
    av_8: 'AV-8B', harrier: '鹞式',
    su_7: '苏-7', su_17: '苏-17', su_22: '苏-22', su_24: '苏-24', su_25: '苏-25',
    su_27: '苏-27', su_30: '苏-30', su_33: '苏-33', su_34: '苏-34', su_35: '苏-35', su_39: '苏-39',
    mig_15: '米格-15', mig_17: '米格-17', mig_19: '米格-19', mig_21: '米格-21',
    mig_23: '米格-23', mig_25: '米格-25', mig_27: '米格-27', mig_29: '米格-29', mig_31: '米格-31',
    tu_2: '图-2', tu_4: '图-4', tu_14: '图-14', tu_16: '图-16', tu_22: '图-22', tu_95: '图-95', tu_160: '图-160',
    il_2: '伊尔-2', il_10: '伊尔-10', il_28: '伊尔-28', il_76: '伊尔-76',
    b_17: 'B-17', b_24: 'B-24', b_25: 'B-25', b_29: 'B-29', b_52: 'B-52', b_52h: 'B-52H', b_57: 'B-57',
    mirage: '幻影', rafale: '阵风', gripen: '鹰狮', typhoon: '台风', tornado: '狂风',
    // 二战/螺旋桨
    bf_109: 'Bf-109', fw_190: 'Fw-190', me_262: 'Me-262', he_111: 'He-111', ju_88: 'Ju-88', do_217: 'Do-217',
    p_38: 'P-38', p_47: 'P-47', p_51: 'P-51', a6m: 'A6M 零战', ki_84: 'Ki-84', ki_43: 'Ki-43',
    spitfire: '喷火', hurricane: '飓风', tempest: '暴风', yak_3: '雅克-3', yak_9: '雅克-9',
    la_5: '拉-5', la_7: '拉-7', i_15: '伊-15', i_16: '伊-16',
    // 地面载具（type 前缀是 tankModels/ 或 ussr/ 等）
    cn_pgz_04a: 'PGZ-04A', cn_pgz_09: 'PGZ-09', cn_zlt_11: 'ZLT-11', cn_ztz_99: '99式',
    us_m1: 'M1 艾布拉姆斯', us_m60: 'M60', us_m109: 'M109', us_hstvl: 'HSTV-L',
    ussr_t_34: 'T-34', ussr_t_54: 'T-54', ussr_t_72: 'T-72', ussr_t_80: 'T-80',
    ussr_bmp_2: 'BMP-2', ussr_2s6: '2S6 通古斯卡', ussr_zsu_23: 'ZSU-23-4',
    ger_leopard: '豹式', ger_leopard_2: '豹2', ger_tiger: '虎式', ger_panther: '黑豹',
    ger_gepard: '猎豹自行高炮',
    // 舰船
    uss_fletcher: '弗莱彻级', uss_iowa: '衣阿华级', ijn_fubuki: '吹雪级',
    gb_tribal: '部族级', ussr_gnevny: '愤怒级'
  };

  /* 图标对照表：map_obj icon → 显示名（敌情） */
  var ICON_NAMES = {
    Fighter: '战斗机', Bomber: '轰炸机', Assault: '攻击机', Attacker: '攻击机',
    Interceptor: '截击机', Helicopter: '直升机', UAV: '无人机', Torpedo: '鱼雷机',
    SPAA: '自行高炮', Artillery: '火炮', AAA: '高炮', Howitzer: '榴弹炮',
    MediumTank: '中型坦克', LightTank: '轻型坦克', HeavyTank: '重型坦克', Tank: '坦克',
    IFV: '步战车', APC: '装甲运兵车', SAM: '地空导弹',
    Frigate: '护卫舰', Destroyer: '驱逐舰', MissileDestroyer: '驱逐舰', Cruiser: '巡洋舰',
    Battleship: '战列舰', Boat: '快艇', Submarine: '潜艇', Carrier: '航母',
    bombing_point: '轰炸点', airfield: '机场',
    respawn_base_fighter: '战机重生点', respawn_base_bomber: '轰炸机重生点', respawn_base_tank: '坦克重生点',
    missile: '导弹', none: ''
  };

  function typeName(id) {
    if (!id) return '';
    var base = String(id).split('/').pop().toLowerCase();
    return MODEL_NAMES[base] || base.replace(/_/g, ' ').toUpperCase();
  }
  function iconName(icon) {
    if (!icon) return '';
    var i = String(icon);
    return ICON_NAMES[i] || (i === 'none' ? '' : i);
  }

  function lookupThrust(type) {
    if (!type) return 0;
    var t = String(type).toLowerCase();
    for (var k in THRUST_DB) { if (t.indexOf(k) === 0) return THRUST_DB[k]; }
    return 0;
  }

  /* 单发最大推力（kN），供发动机推力读数换算 */
  if (window.KZ) KZ.maxThrust = function () { return settings.maxThrust || 110; };
  if (window.KZ) KZ.typeName = typeName;
  if (window.KZ) KZ.iconName = iconName;

  var lastReadout = 0;
  function updateReadout(C, V) {
    var now = performance.now();
    if (now - lastReadout < 220) return;
    lastReadout = now;
    var spd = Math.round(C.ias);
    var hdg = Math.round(C.hdg) % 360;
    var trk = (V.trk >= 0 && now - V.trkAt < 6000) ? Math.round(V.trk) % 360 : hdg;
    var el1 = $('rNose'), el2 = $('rSpd'), el3 = $('rVel');
    if (el1) el1.textContent = ('00' + hdg).slice(-3) + '\u00b0 / ' + (C.pitch >= 0 ? '+' : '') + C.pitch.toFixed(1) + '\u00b0';
    if (el2) el2.textContent = spd + ' ' + (window.KZ ? KZ.speedUnit() : 'KM/H') + ' · M ' + C.mach.toFixed(2);
    if (el3) el3.textContent = ('00' + trk).slice(-3) + '\u00b0 / \u03b1 ' + C.aoa.toFixed(1) + '\u00b0';
  }

  function applyTheme(id) {
    settings.theme = id;
    saveSettings();
    if (window.KZ) {
      KZ.setLang(settings.lang || 'zh');
      KZ.setUnits(settings.units || 'metric');
    }
    themeApi = Themes.build(id, $('gauges'));
  }

  /* 布局：自动 / 左右 / 上下 / 仅仪表 / 仅 3D */
  function applyLayoutMode(m) {
    settings.layout = m;
    var st = $('stage');
    st.classList.remove('layout-lr', 'layout-tb', 'layout-mfd', 'layout-3d');
    if (m === 'lr') st.classList.add('layout-lr');
    else if (m === 'tb') st.classList.add('layout-tb');
    else if (m === 'mfd') st.classList.add('layout-mfd');
    else if (m === '3d') st.classList.add('layout-3d');
    saveSettings();
  }

  /* 右侧视图：坐标系（斜二测） / 姿态球 / 3D 模型 */
  var obliqueApi = null;

  function applyModelView(mode) {
    var m = (mode === 'model' || mode === 'scope' || mode === 'axes') ? mode : 'axes';
    settings.view = m;
    settings.showModel = (m === 'model');
    var v = $('view3d');
    v.classList.remove('scope-on', 'axes-on', 'model-on');
    v.classList.add(m === 'model' ? 'model-on' : (m === 'scope' ? 'scope-on' : 'axes-on'));
    markSeg('setModel3D', m, 'data-v');
    saveSettings();
  }

  function applyUiMode(m) {
    settings.ui = m;
    document.body.classList.toggle('ui-light', m === 'light');
    saveSettings();
  }

  function applyLang(m) {
    settings.lang = m;
    if (window.KZ) { KZ.setLang(m); KZ.applyDom(); }
    setModelLabel(modelLabel);
    applyTheme(settings.theme);
    saveSettings();
  }

  function applyUnits(m) {
    settings.units = m;
    if (window.KZ) KZ.setUnits(m);
    applyTheme(settings.theme);
    saveSettings();
  }

  /* ============================================================
     渲染循环
     ============================================================ */
  var last = performance.now();
  var uiAcc = 0;

  function frame(now) {
    requestAnimationFrame(frame);
    var dt = Math.min(0.1, (now - last) / 1000);
    last = now;

    if (CFG.mock) mockTick(dt);
    if (CFG.fixed) { V.pitch = CFG.fixed[0]; V.roll = CFG.fixed[1]; V.attSrc = 'FIXED'; }
    if (qs.get('gear') !== null) { V.gear = parseFloat(qs.get('gear')) || 0; V.gears = null; }

    var k = 1 - Math.exp(-dt / 0.10);
    C.ias = lerp(C.ias, V.ias, k);
    C.tas = lerp(C.tas, V.tas, k);
    C.alt = lerp(C.alt, V.alt, k);
    C.vy = lerp(C.vy, V.vy, k);
    C.mach = lerp(C.mach, V.mach, k);
    C.aoa = lerp(C.aoa, V.aoa, k);
    C.aos = lerp(C.aos, V.aos, k);
    C.g = lerp(C.g, V.g, k);
    C.fuel = lerp(C.fuel, V.fuel, k);
    C.fuel0 = V.fuel0 || C.fuel0;
    C.throttle = lerp(C.throttle, V.throttle, k);
    C.oil = lerp(C.oil, V.oil, k);
    C.gear = lerp(C.gear, V.gear, 1 - Math.exp(-dt / 0.05));
    C.flaps = lerp(C.flaps, V.flaps, k);
    C.brake = lerp(C.brake, V.brake, k);
    C.engCount = V.engCount;
    for (var i = 0; i < 8; i++) {
      C.rpm[i] = lerp(C.rpm[i] || 0, V.rpm[i] || 0, k);
      C.thr[i] = lerp(C.thr[i] || 0, V.thr[i] || 0, k);
    }

    C.pitch = lerp(C.pitch, V.pitch, 1 - Math.exp(-dt / 0.14));
    C.roll = lerp(C.roll, V.roll, 1 - Math.exp(-dt / 0.14));
    var dh = wrap180(V.hdg - C.hdg);
    C.hdg = (C.hdg + dh * (1 - Math.exp(-dt / 0.16)) + 360) % 360;

    updateCalc(C, V);
    var view = settings.view || 'axes';
    if (view === 'model') Attitude3D.set(C.pitch, C.roll, C.hdg, C.aoa, C.aos);
    if (view === 'scope' && attScope) attScope.set(C, V);
    if (view === 'axes' && obliqueApi) obliqueApi.set(C, V);
    updateReadout(C, V);
    if (settings.scale) bankScale.set(C.roll);
    if (themeApi) themeApi.update(C, V, connected);

    uiAcc += dt;
    if (uiAcc > 0.1) { uiAcc = 0; updateUi(); }
  }

  function updateUi() {
    $('pitchVal').textContent = (C.pitch >= 0 ? '+' : '') + C.pitch.toFixed(1) + '°';
    $('bankVal').textContent = (C.roll >= 0 ? 'R' : 'L') + Math.abs(C.roll).toFixed(0) + '°';
    $('hdgVal').textContent = ('00' + Math.round(C.hdg) % 360).slice(-3);

    var trkOk = V.trk >= 0 && performance.now() - V.trkAt < 6000;
    $('trkVal').textContent = trkOk ? ('00' + Math.round(V.trk) % 360).slice(-3) : '---';
    $('stallWarn').classList.toggle('on', C.aoa > 24);
    $('badgeAtt').textContent = 'AHRS ' + (V.attSrc || '—');
    $('badgeAtt').className = 'badge ' + (V.attSrc === 'GAME' ? 'live' : V.attSrc ? 'est' : '');

    var mode;
    if (V.valid) mode = C.ias > 30 ? 'AIRBORNE' : 'GROUND';
    else if (CFG.mock) mode = 'DEMO';
    else mode = serverOk ? 'HANGAR' : 'STANDBY';
    $('badgeMode').textContent = mode;
    $('acType').textContent = V.type ? typeName(V.type) : '—';
    var vm = settings.view || 'axes';
    $('v3note').textContent = vm === 'model'
      ? (KZ.t ? KZ.t('dragHint') : '拖动旋转 · 滚轮缩放 · 双击复位')
      : (vm === 'axes' ? '斜二测 · OBLIQUE' : 'ATTITUDE');
  }

  /* ============================================================
     时钟 / 交互
     ============================================================ */
  function clockTick() {
    var d = new Date();
    $('clock').textContent = [d.getHours(), d.getMinutes(), d.getSeconds()]
      .map(function (x) { return ('0' + x).slice(-2); }).join(':');
    if (started) {
      var s = Math.floor((performance.now() - started) / 1000);
      $('session').textContent = 'T+' + ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + (s % 60)).slice(-2);
    }
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(function () { });
    else document.exitFullscreen();
  }

  function bindKeys() {
    $('btnFull').addEventListener('click', toggleFullscreen);
    window.addEventListener('keydown', function (e) {
      var k = e.key.toLowerCase();
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (k === 'f') toggleFullscreen();
      else if (k === 's') { openSettings($('settings').classList.contains('hidden')); }
      else if (k === 'escape') openSettings(false);
      else if (k === 'i') {
        settings.pitchSign *= -1; saveSettings();
        toast('俯仰方向已翻转（' + (settings.pitchSign > 0 ? '默认' : '反向') + '）');
      } else if (k === 'o') {
        settings.rollSign *= -1; saveSettings();
        toast('坡度方向已翻转（' + (settings.rollSign > 0 ? '默认' : '反向') + '）');
      }
    });
  }

  /* ============================================================
     启动
     ============================================================ */
  function boot() {
    applyTheme(qs.get('theme') || settings.theme);
    bankScale = Gauges.makeBankScale($('bankScale'));
    Attitude3D.init($('c3d'));
    attScope = Gauges.makeAttScope($('attScope'));
    obliqueApi = Gauges.makeOblique($('oblique'));
    applyModelView(settings.view || 'axes');
    Attitude3D.setTransform(settings.modelYaw, settings.modelScale);
    applySensor(settings.sensor || 'tgp');
    initModel();

    bindKeys();
    bindSettings();
    syncSettingsUi();
    $('bankScaleBox').style.display = settings.scale ? '' : 'none';

    if (window.KZ) { KZ.setLang(settings.lang || 'zh'); KZ.setUnits(settings.units || 'metric'); KZ.applyDom(); }
    applyUiMode(settings.ui || 'dark');
    applyLayoutMode(settings.layout || 'auto');

    if (qs.has('settings')) openSettings(true);

    clockTick();
    setInterval(clockTick, 1000);

    if (CFG.mock) {
      setLink(true, 'DEMO MODE');
      $('linkDot').className = 'dot warn';
      toast('演示模式：模拟数据，按 S 打开设置', 3200);
      started = performance.now();
    } else {
      setLink(false, 'CONNECTING…');
      setInterval(poll, CFG.pollMs);
      setInterval(pollMap, 700);
      fetchGrid();
    poll(); pollMap();
      setTimeout(function () {
        if (!connected) toast('未连接到 ' + CFG.api + ' —— 请先启动游戏', 4000);
      }, 2500);
    }

    requestAnimationFrame(frame);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();



