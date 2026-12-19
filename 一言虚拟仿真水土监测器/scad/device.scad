// 一言虚拟仿真水土监测器 —— 设备三维模型（OpenSCAD 2021.01）
// 单位 mm。底板左下角为 XY 原点；电源边（DC1/SW1/P1）为前边 Y=0；Z 自外壳底面向上。
//
// 几何来源
//   外壳：沿用 3D外壳建模/水土信息检测设备_概念装配.scad（V3.1）与 底板接口坐标.json
//   器件：嘉立创 Gerber 飞针文件（底板 2026-11-11、核心板 V2.0 2026-12-05、信号板 V4.1 2026-11-16），
//         由 tools/gen_board_scad.py 生成到 generated/*.scad
//   说明：本模型用于运行可视化，板间层高、相机槽、排线弯曲半径等仍为概念值，不作干涉/打印依据。
//
// 用法：openscad -o out.stl -D 'part="tray"' device.scad      part="all" 导出整机

include <generated/base.scad>
include <generated/core.scad>
include <generated/signal.scad>

part = "all";
$fn = 32;

// ---------------- 布局常量 ----------------
core_dx = 0;                     // 核心板整体 X 修正：0 = 按 11-11 底板排母实际位置；4.139 = V3 概念模型位置
core_x0 = 50.754 + core_dx;      // 核心板左边界（板框 X 向 -1.7..49.5，排母中心 3.683 / 45.085）
core_y0 = 0.182;
core_z0 = 16;
scr_x0  = core_x0 + 3.11;        // 屏幕扩展板：居中叠装在核心板上
scr_y0  = core_y0;
scr_z0  = 25;
sig_x0  = 136;                   // 信号板：底面朝上安装（GNSS 陶瓷天线朝天）
sig_y0  = 75;
sig_z0  = 25.6;                  // 翻转后 PCB 占 Z 24..25.6
cam_x0  = -24.18503; cam_y0 = 17.464; cam_z0 = 15.6;

// 外壳开口（V3：x,y,z,宽,深,高）
side = [[14.6592,114,4,29,5,16],[64.9968,114,4,22,5,16],[124,-9,4,44,5,18],[-9,14.464,6,5,30,29],[67.2916,-9,7,15,5,28]];
top  = [[135.25,74.25,29,31.5736,35.5868,5],[-9,14.464,29,25.81497,30,5],[56.0026,-2,29,48.98,74,5],[67.2916,-9,29,15,9,5]];

// ---------------- 通用模块 ----------------
module box(b) { translate([b[0],b[1],b[2]]) cube([b[3],b[4],b[5]]); }

// 器件盒：p = [x, y, w, d, h, rot, cls, desig, layer]；z0 = 板面高度；layer=="B" 的器件向下
module pbox(p, z0) {
  zb = (p[8] == "B") ? z0 - p[4] : z0;
  translate([p[0], p[1], zb]) rotate([0, 0, p[5]])
    if (p[6] == "can") cylinder(d=p[2], h=p[4]);
    else translate([-p[2]/2, -p[3]/2, 0]) cube([p[2], p[3], p[4]]);
}
module pgroup(list, cls, z0) { for (p = list) if (p[6] == cls) pbox(p, z0); }
module emit(name, list, cls, z0) { if (part == name || part == "all") pgroup(list, cls, z0); }

module tube(pts, d = 1.6) {
  for (i = [0 : len(pts) - 2])
    hull() { translate(pts[i]) sphere(d = d, $fn = 10); translate(pts[i+1]) sphere(d = d, $fn = 10); }
}
// 排线：YZ 平面内的折线带，X 向宽度 w
module band(pts, x0, w, t = 0.4) {
  for (i = [0 : len(pts) - 2])
    hull() {
      translate([x0, pts[i][0] - t/2, pts[i][1] - t/2]) cube([w, t, t]);
      translate([x0, pts[i+1][0] - t/2, pts[i+1][1] - t/2]) cube([w, t, t]);
    }
}

// ---------------- 外壳（V3） ----------------
module rounded(z, h, inset) {
  translate([83.5, 55, z]) linear_extrude(h) offset(r = 6 - inset) square([169.8, 112.8], center = true);
}
module cuts() {
  for (b = side) {
    left = b[0] == -9; rear = b[1] > 110;
    hull() {
      box(b);
      if (left) box([-7.55, b[1] - 1, b[2] - 1, .2, b[4] + 2, b[5] + 2]);
      else box([b[0] - 1, rear ? 117.35 : -7.55, b[2] - 1, b[3] + 2, .2, b[5] + 2]);
    }
  }
  for (b = top) hull() { box(b); box([b[0] - 1, b[1] - 1, 32, b[3] + 2, b[4] + 2, .2]); }
}
if (part == "tray" || part == "all")
  difference() { rounded(0, 23, 0); rounded(2.4, 22, 2.4); cuts(); }
if (part == "lid" || part == "all")
  difference() { rounded(23, 9, 0); rounded(22, 7.6, 2.4); cuts(); }

// ---------------- 底板（采集底板 167×110） ----------------
if (part == "base_pcb" || part == "all") translate([0, 0, 5]) cube([167, 110, 1.6]);
emit("base_hdr",     base_parts, "hdr",     6.6);
emit("base_term",    base_parts, "term",    6.6);
emit("base_ic",      base_parts, "ic",      6.6);
emit("base_passive", base_parts, "passive", 6.6);
emit("base_power",   base_parts, "power",   6.6);
emit("base_can",     base_parts, "can",     6.6);
emit("base_led",     base_parts, "led",     6.6);
emit("base_btn",     base_parts, "btn",     6.6);

// ---------------- 核心板（F407 Core V2.0） ----------------
translate([core_x0 + 1.7, core_y0, core_z0]) {
  if (part == "core_pcb" || part == "all") translate([-1.7, 0, 0]) cube([51.2, 66.96, 1.6]);
  emit("core_hdr",     core_parts, "hdr",     1.6);
  emit("core_ic",      core_parts, "ic",      1.6);
  emit("core_passive", core_parts, "passive", 1.6);
  emit("core_power",   core_parts, "power",   1.6);
  emit("core_metal",   core_parts, "metal",   1.6);
  emit("core_led",     core_parts, "led",     1.6);
  emit("core_btn",     core_parts, "btn",     1.6);
}

// ---------------- 屏幕扩展板（2.0 寸，叠装在核心板上） ----------------
if (part == "screen_pcb" || part == "all") translate([scr_x0, scr_y0, scr_z0]) cube([44.98, 69.97, 2]);
if (part == "screen_lcd" || part == "all") translate([scr_x0 + 2, scr_y0 + 7, scr_z0 + 2]) cube([41, 52, 3]);
if (part == "screen_btn" || part == "all")
  for (i = [0 : 2]) translate([scr_x0 + 10.49 + 10 * i, scr_y0 + 62, scr_z0 + 2]) cube([4, 5, 3]);
if (part == "screen_fpc" || part == "all") translate([scr_x0 + 9.289, scr_y0, scr_z0 - 1.1]) cube([15, 3, 1.1]);

// ---------------- 信号板（Air780EG + GNSS，底面朝上） ----------------
translate([sig_x0, sig_y0, sig_z0]) rotate([180, 0, 0]) {
  if (part == "signal_pcb" || part == "all") translate([0, -34.163, 0]) cube([30.0736, 34.163, 1.6]);
  emit("signal_metal",   signal_parts, "metal",   1.6);
  emit("signal_term",    signal_parts, "term",    1.6);
  emit("signal_ic",      signal_parts, "ic",      1.6);
  emit("signal_passive", signal_parts, "passive", 1.6);
  emit("signal_power",   signal_parts, "power",   1.6);
  emit("signal_btn",     signal_parts, "btn",     1.6);
  emit("signal_led",     signal_parts, "led",     1.6);
  emit("signal_patch",   signal_parts, "patch",   1.6);
}

// ---------------- 摄像头模组（OV5640，外伸到左壁之外） ----------------
if (part == "camera_pcb" || part == "all") translate([cam_x0, cam_y0, cam_z0]) cube([36, 24, 1.6]);
if (part == "camera_lens" || part == "all")
  translate([-18.185, 29.464, 17.2]) { cylinder(d = 8, h = 5.6); translate([0, 0, 5.6]) cylinder(d = 7.3, h = 1.8); }
if (part == "camera_glass" || part == "all") translate([-18.185, 29.464, 24.6]) cylinder(d = 5.6, h = 0.6);

// ---------------- FFC 排线（屏幕板 FPC → 前壁槽 → 底板 FPC1） ----------------
if (part == "ribbon" || part == "all")
  band([[1.5, 24.4], [-4, 24.6], [-8, 23.5], [-11.5, 20], [-12.5, 17], [-11.5, 14], [-8, 10.8], [-4, 10.2], [1.5, 10.2]],
       68.79, 12, 0.4);

// ---------------- 底板 CN1 → 信号板 CN2 引线（6 芯） ----------------
if (part == "wires" || part == "all")
  for (i = [0 : 5]) {
    xa = 154.349 + (i - 2.5) * 2.5;
    ya = 83.915 + (i - 2.5) * 2.5;
    tube([[xa, 109.2, 11.5], [xa, 112.5, 15], [158 + i * 1.1, 103, 21.5], [162.365, ya + 5, 16.5], [162.365, ya, 14.8]], 1.5);
  }

// ---------------- 4G 外置天线（IPEX 座 RF1 → 顶窗 → 壳外） ----------------
if (part == "antenna" || part == "all") {
  tube([[158.149, 93.669, 22.6], [168.5, 94, 21.5], [169.2, 94, 27], [165.5, 94, 31.5], [165.5, 94, 37], [172, 94, 42], [181, 94, 46]], 1.8);
  translate([181, 78, 44]) cube([13, 32, 74]);           // 桨状天线本体
  translate([179, 86, 40]) cube([9, 16, 6]);             // 底座
}

// ---------------- 土壤探针（五插针，123×45×15，线长 2 m）与 CN4 接线 ----------------
probe_x = 80; probe_y = 200; soil_top = 60;
if (part == "probe" || part == "all") {
  translate([probe_x - 22.5, probe_y - 7.5, soil_top]) cube([45, 15, 78]);       // 环氧树脂本体
  translate([probe_x, probe_y, soil_top + 78]) cylinder(d = 12, h = 14);          // 电缆接头
}
if (part == "probe_pins" || part == "all")
  for (i = [-2 : 2]) translate([probe_x + i * 8 - 1.5, probe_y - 1.5, soil_top - 45]) cube([3, 3, 45]);
if (part == "probe_cable" || part == "all")
  tube([[probe_x, probe_y, soil_top + 92], [probe_x, probe_y, soil_top + 112], [79, 176, 150], [77, 140, 92], [76, 124, 34], [76, 121, 14]], 3.4);
// CN4 四芯：棕=隔离12V+  黄=A  黑=隔离地  蓝=B
wire_col = ["wire_br", "wire_ye", "wire_bk", "wire_bl"];
for (i = [0 : 3])
  if (part == wire_col[i] || part == "all")
    tube([[76, 121, 13.5], [76 + (i - 1.5) * 1.2, 118.5, 12.6], [70.28 + i * 3.81, 114.5, 11.6], [70.28 + i * 3.81, 110.6, 11.6]], 1.7);

// ---------------- 场景：土体（颜色随含水率在界面中动态变化） ----------------
if (part == "env_soil" || part == "all") translate([20, 150, 0]) cube([120, 100, soil_top]);
