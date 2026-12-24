// ComfyUI-PaintCanvas frontend extension.
//
// Adds a paint canvas UI to the PaintCanvas node:
//   - brush / eraser / line / fill painting on a dedicated paint layer
//   - importing an externally drawn picture INTO the paint layer
//     (unlike the underlay, it is output)
//   - an underlay (reference) image that can be placed, moved and
//     scaled, but is never part of the output
//   - a rectangular selection defining the output region
//   - a checkpoint pause for two-stage generation: with a stage-1
//     image connected to the `image` input, execution stops at this
//     node, the image lands in the paint layer for editing, and the
//     next queue sends the edited layer into stage 2
//
// Everything (canvas size, selection, paint layer PNG, underlay
// source + transform) is serialized into the node's hidden `state`
// STRING widget, so it is saved with the workflow.  The Python side
// only ever reads the paint layer + selection (see paint_core.py).

import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";

const NODE_NAME = "PaintCanvas";
const DEFAULT_W = 1024;
const DEFAULT_H = 1024;
const MAX_DISPLAY_H = 640;
const UNDO_LIMIT = 30;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
    if (!m) return [0, 0, 0];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

let styleInjected = false;
function injectStyle() {
    if (styleInjected) return;
    styleInjected = true;
    const style = document.createElement("style");
    style.textContent = `
.pc-root { display:flex; flex-direction:column; gap:4px; padding:4px 6px 6px;
  font:11px/1.4 sans-serif; color:#ddd; box-sizing:border-box; width:100%; }
.pc-root * { box-sizing:border-box; }
.pc-row { display:flex; flex-wrap:wrap; align-items:center; gap:4px; }
.pc-row .pc-sep { width:1px; align-self:stretch; background:#444; margin:0 2px; }
.pc-btn { background:#2a2a2a; color:#ddd; border:1px solid #555; border-radius:4px;
  padding:2px 8px; cursor:pointer; font-size:11px; white-space:nowrap; }
.pc-btn:hover { background:#3a3a3a; }
.pc-btn.pc-active { background:#2e5f8a; border-color:#4a90c4; color:#fff; }
.pc-btn:disabled { opacity:.4; cursor:default; }
.pc-root input[type="color"] { width:30px; height:20px; padding:0; border:1px solid #555;
  background:none; cursor:pointer; }
.pc-root input[type="range"] { width:56px; }
.pc-root input[type="number"] { width:58px; background:#1c1c1c; color:#ddd;
  border:1px solid #555; border-radius:4px; padding:1px 4px; font-size:11px; }
.pc-root label { display:inline-flex; align-items:center; gap:2px; white-space:nowrap; }
.pc-canvas-wrap { display:flex; justify-content:center; background:#181818;
  border:1px solid #444; border-radius:4px; overflow:hidden; }
.pc-canvas { display:block; touch-action:none; cursor:crosshair; outline:none; }
.pc-status { color:#9ab; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.pc-banner { display:none; background:#5a3d12; color:#ffd9a0;
  border:1px solid #a8732a; border-radius:4px; padding:3px 8px; }
.pc-banner.pc-show { display:block; }
`;
    document.head.appendChild(style);
}

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
}

class PaintCanvasUI {
    constructor(node, stateWidget) {
        this.node = node;
        this.stateWidget = stateWidget;

        // --- model state (serialized) ---
        this.canvasW = DEFAULT_W;
        this.canvasH = DEFAULT_H;
        this.selection = { x: 0, y: 0, w: DEFAULT_W, h: DEFAULT_H };
        this.bg = "#ffffff";           // or "transparent"
        this.pauseMode = "pause";      // off | pause | resume
        this.paused = false;           // stopped here, awaiting edit
        this.paintDataUrl = null;
        this.underlay = null;          // {img, source, x,y,w,h,opacity,visible}

        // --- tool state (not serialized) ---
        this.tool = "brush";           // brush | eraser | line | fill | move | select
        this.brushColor = "#000000";
        this.brushSize = 24;
        this.brushOpacity = 1.0;
        this.snap8 = true;
        this.undoStack = [];
        this.redoStack = [];
        this.drag = null;
        this.hover = null;
        this.loading = false;
        this.measuredChromeH = 150;

        // paint layer (logical resolution, transparent)
        this.paintCanvas = document.createElement("canvas");
        this.paintCanvas.width = this.canvasW;
        this.paintCanvas.height = this.canvasH;
        this.paintCtx = this.paintCanvas.getContext("2d");

        this.buildDom();
        this.bindEvents();
        this.syncControls();
    }

    // ---------------------------------------------------------------- DOM
    buildDom() {
        injectStyle();
        const root = el("div", "pc-root");
        this.root = root;

        const stop = (e) => e.stopPropagation();
        root.addEventListener("pointerdown", stop);
        root.addEventListener("mousedown", stop);
        root.addEventListener("contextmenu", (e) => e.preventDefault());

        // row 0: checkpoint pause (two-stage generation)
        const row0 = el("div", "pc-row");
        row0.appendChild(el("span", null, "一時停止:"));
        this.pauseBtns = {};
        for (const [mode, label, title] of [
            ["off", "通常", "一時停止しない（image入力は無視）"],
            ["pause", "一時停止する",
             "image入力に1段階目の画像をつないで実行すると、ここで止まって画像が描画レイヤーに入る"],
            ["resume", "編集済みで再開",
             "再実行すると編集済みの描画レイヤーが出力され、2段階目へ進む"],
        ]) {
            const b = el("button", "pc-btn", label);
            b.title = title;
            b.addEventListener("click", () => this.setPauseMode(mode));
            this.pauseBtns[mode] = b;
            row0.appendChild(b);
        }
        this.importPauseBtn = el("button", "pc-btn", "停止画像を取り込む");
        this.importPauseBtn.title =
            "一時停止で受け取った1段階目の画像を描画レイヤーへ取り込む" +
            "（自動取り込みを取りこぼしたとき用）";
        row0.appendChild(this.importPauseBtn);
        root.appendChild(row0);
        this.banner = el("div", "pc-banner",
            "⏸ 一時停止中：1段階目の画像を取り込みました。編集して再実行すると2段階目へ進みます");
        root.appendChild(this.banner);

        // row 1: tools + brush
        const row1 = el("div", "pc-row");
        this.toolBtns = {};
        for (const [tool, label, title] of [
            ["brush", "ブラシ", "ブラシ (B) / 右ドラッグで消しゴム"],
            ["eraser", "消しゴム", "消しゴム (E)"],
            ["line", "直線", "直線 (L) / Shiftで45度スナップ / 右ドラッグで消しゴム直線"],
            ["fill", "塗りつぶし", "塗りつぶし (F) / クリックした領域を現在の色で塗る / Shift+クリックで全面"],
            ["move", "下絵移動", "下絵の移動・拡縮 (M) / ホイールで拡縮"],
            ["select", "出力範囲", "出力する矩形範囲の選択 (R)"],
        ]) {
            const b = el("button", "pc-btn", label);
            b.title = title;
            b.addEventListener("click", () => this.setTool(tool));
            this.toolBtns[tool] = b;
            row1.appendChild(b);
        }
        row1.appendChild(el("div", "pc-sep"));
        this.colorInput = el("input");
        this.colorInput.type = "color";
        this.colorInput.title = "ブラシ色";
        row1.appendChild(this.colorInput);
        const sizeLabel = el("label", null, "太さ");
        this.sizeInput = el("input");
        this.sizeInput.type = "range";
        this.sizeInput.min = "1";
        this.sizeInput.max = "256";
        this.sizeInput.title = "ブラシの太さ（キャンバス上ホイールでも変更）";
        this.sizeVal = el("span", null, "");
        sizeLabel.append(this.sizeInput, this.sizeVal);
        row1.appendChild(sizeLabel);
        const opLabel = el("label", null, "濃さ");
        this.opacityInput = el("input");
        this.opacityInput.type = "range";
        this.opacityInput.min = "1";
        this.opacityInput.max = "100";
        this.opacityInput.title = "ブラシの不透明度";
        opLabel.appendChild(this.opacityInput);
        row1.appendChild(opLabel);
        root.appendChild(row1);

        // row 2: underlay + background
        const row2 = el("div", "pc-row");
        row2.appendChild(el("span", null, "下絵:"));
        this.uploadBtn = el("button", "pc-btn", "画像を選ぶ");
        this.uploadBtn.title = "下絵画像を読み込む（キャンバスへドラッグ&ドロップも可）。下絵は出力されません";
        this.fileInput = el("input");
        this.fileInput.type = "file";
        this.fileInput.accept = "image/*";
        this.fileInput.style.display = "none";
        row2.append(this.uploadBtn, this.fileInput);
        const uOpLabel = el("label", null, "濃さ");
        this.underlayOpacity = el("input");
        this.underlayOpacity.type = "range";
        this.underlayOpacity.min = "5";
        this.underlayOpacity.max = "100";
        uOpLabel.appendChild(this.underlayOpacity);
        row2.appendChild(uOpLabel);
        this.fitBtn = el("button", "pc-btn", "合わせる");
        this.fitBtn.title = "下絵をキャンバスにフィットさせる";
        this.removeUnderlayBtn = el("button", "pc-btn", "消す");
        const visLabel = el("label", null, "表示");
        this.underlayVisible = el("input");
        this.underlayVisible.type = "checkbox";
        visLabel.appendChild(this.underlayVisible);
        row2.append(this.fitBtn, this.removeUnderlayBtn, visLabel);
        row2.appendChild(el("div", "pc-sep"));
        const bgLabel = el("label", null, "背景");
        this.bgColorInput = el("input");
        this.bgColorInput.type = "color";
        this.bgColorInput.title = "出力の背景色（描かれていない部分）";
        bgLabel.appendChild(this.bgColorInput);
        const bgTLabel = el("label", null, "透明");
        this.bgTransparent = el("input");
        this.bgTransparent.type = "checkbox";
        this.bgTransparent.title = "背景を透明にする（IMAGEは黒地、MASKに描画アルファ）";
        bgTLabel.appendChild(this.bgTransparent);
        row2.append(bgLabel, bgTLabel);
        root.appendChild(row2);

        // row 2b: import a picture into the paint layer (output),
        // as opposed to the underlay above (never output)
        const row2b = el("div", "pc-row");
        row2b.appendChild(el("span", null, "描画:"));
        this.importPaintBtn = el("button", "pc-btn", "絵を読み込む");
        this.importPaintBtn.title =
            "外部で描いた絵を描画レイヤーとして読み込む。" +
            "キャンバスが絵の大きさになり、そのまま出力できる" +
            "（Alt+ドラッグ＆ドロップでも可、元に戻すで復帰）";
        this.pastePaintBtn = el("button", "pc-btn", "貼り付け");
        this.pastePaintBtn.title =
            "絵を今のキャンバスにフィットさせて描画レイヤーへ貼る" +
            "（キャンバスの大きさは変わらない。Ctrl+Vでも可）";
        this.paintFileInput = el("input");
        this.paintFileInput.type = "file";
        this.paintFileInput.accept = "image/*";
        this.paintFileInput.style.display = "none";
        row2b.append(this.importPaintBtn, this.pastePaintBtn,
            this.paintFileInput,
            el("span", null, "※下絵と違い出力されます"));
        root.appendChild(row2b);

        // row 3: canvas size / selection / history
        const row3 = el("div", "pc-row");
        row3.appendChild(el("span", null, "キャンバス:"));
        this.canvasWInput = el("input");
        this.canvasWInput.type = "number";
        this.canvasWInput.min = "16";
        this.canvasWInput.max = "8192";
        this.canvasHInput = el("input");
        this.canvasHInput.type = "number";
        this.canvasHInput.min = "16";
        this.canvasHInput.max = "8192";
        this.applySizeBtn = el("button", "pc-btn", "適用");
        row3.append(this.canvasWInput, el("span", null, "×"), this.canvasHInput,
            this.applySizeBtn);
        this.selectAllBtn = el("button", "pc-btn", "全体を選択");
        const snapLabel = el("label", null, "8pxスナップ");
        this.snapInput = el("input");
        this.snapInput.type = "checkbox";
        snapLabel.appendChild(this.snapInput);
        row3.append(this.selectAllBtn, snapLabel);
        row3.appendChild(el("div", "pc-sep"));
        this.undoBtn = el("button", "pc-btn", "元に戻す");
        this.redoBtn = el("button", "pc-btn", "やり直す");
        this.clearBtn = el("button", "pc-btn", "全消し");
        row3.append(this.undoBtn, this.redoBtn, this.clearBtn);
        root.appendChild(row3);

        // canvas
        this.canvasWrap = el("div", "pc-canvas-wrap");
        this.canvas = el("canvas", "pc-canvas");
        this.canvas.tabIndex = 0;
        this.canvasWrap.appendChild(this.canvas);
        root.appendChild(this.canvasWrap);
        this.ctx = this.canvas.getContext("2d");

        this.status = el("div", "pc-status", "");
        root.appendChild(this.status);
    }

    bindEvents() {
        this.colorInput.addEventListener("input", () => {
            this.brushColor = this.colorInput.value;
        });
        this.sizeInput.addEventListener("input", () => {
            this.brushSize = Number(this.sizeInput.value);
            this.sizeVal.textContent = String(this.brushSize);
            this.render();
        });
        this.opacityInput.addEventListener("input", () => {
            this.brushOpacity = Number(this.opacityInput.value) / 100;
        });
        this.importPauseBtn.addEventListener("click", () => {
            this.loadPauseImage({
                filename: `paintcanvas_pause_${this.node.id}.png`,
                subfolder: "", type: "temp",
            });
        });
        this.uploadBtn.addEventListener("click", () => this.fileInput.click());
        this.fileInput.addEventListener("change", () => {
            const f = this.fileInput.files?.[0];
            if (f) this.loadUnderlayFile(f);
            this.fileInput.value = "";
        });
        this.importPaintBtn.addEventListener("click", () => {
            this.paintImportMode = "canvas";
            this.paintFileInput.click();
        });
        this.pastePaintBtn.addEventListener("click", () => {
            this.paintImportMode = "paste";
            this.paintFileInput.click();
        });
        this.paintFileInput.addEventListener("change", () => {
            const f = this.paintFileInput.files?.[0];
            if (f) this.loadPaintImageFile(f, this.paintImportMode || "canvas");
            this.paintFileInput.value = "";
        });
        this.root.addEventListener("paste", (e) => {
            const f = [...(e.clipboardData?.files || [])]
                .find((file) => file.type.startsWith("image/"));
            if (f) {
                e.preventDefault();
                e.stopPropagation();
                this.loadPaintImageFile(f, "paste");
            }
        });
        this.underlayOpacity.addEventListener("input", () => {
            if (this.underlay) {
                this.underlay.opacity = Number(this.underlayOpacity.value) / 100;
                this.render();
                this.serialize();
            }
        });
        this.underlayVisible.addEventListener("change", () => {
            if (this.underlay) {
                this.underlay.visible = this.underlayVisible.checked;
                this.render();
                this.serialize();
            }
        });
        this.fitBtn.addEventListener("click", () => {
            if (this.underlay) { this.fitUnderlay(); this.render(); this.serialize(); }
        });
        this.removeUnderlayBtn.addEventListener("click", () => {
            this.underlay = null;
            this.syncControls();
            this.render();
            this.serialize();
        });
        this.bgColorInput.addEventListener("input", () => {
            if (!this.bgTransparent.checked) {
                this.bg = this.bgColorInput.value;
                this.render();
                this.serialize();
            }
        });
        this.bgTransparent.addEventListener("change", () => {
            this.bg = this.bgTransparent.checked
                ? "transparent" : this.bgColorInput.value;
            this.render();
            this.serialize();
        });
        this.applySizeBtn.addEventListener("click", () => {
            this.resizeCanvas(Number(this.canvasWInput.value),
                Number(this.canvasHInput.value));
        });
        this.selectAllBtn.addEventListener("click", () => {
            this.selection = { x: 0, y: 0, w: this.canvasW, h: this.canvasH };
            this.render();
            this.serialize();
            this.updateStatus();
        });
        this.snapInput.addEventListener("change", () => {
            this.snap8 = this.snapInput.checked;
        });
        this.undoBtn.addEventListener("click", () => this.undo());
        this.redoBtn.addEventListener("click", () => this.redo());
        this.clearBtn.addEventListener("click", () => {
            this.pushUndo();
            this.paintCtx.clearRect(0, 0, this.canvasW, this.canvasH);
            this.paintChanged();
        });

        const c = this.canvas;
        c.addEventListener("pointerdown", (e) => this.onPointerDown(e));
        c.addEventListener("pointermove", (e) => this.onPointerMove(e));
        c.addEventListener("pointerup", (e) => this.onPointerUp(e));
        c.addEventListener("pointercancel", (e) => this.onPointerUp(e));
        c.addEventListener("pointerleave", () => { this.hover = null; this.render(); });
        c.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
        c.addEventListener("dragover", (e) => e.preventDefault());
        c.addEventListener("drop", (e) => {
            e.preventDefault();
            const f = e.dataTransfer?.files?.[0];
            if (f && f.type.startsWith("image/")) {
                // plain drop = underlay (not output);
                // Alt+drop = import into the paint layer (output)
                if (e.altKey) this.loadPaintImageFile(f, "canvas");
                else this.loadUnderlayFile(f);
            }
        });
        this.root.addEventListener("keydown", (e) => this.onKeyDown(e));

        this.resizeObserver = new ResizeObserver(() => this.layout());
        this.resizeObserver.observe(this.root);
    }

    // ------------------------------------------------------------ sizing
    displaySize(containerW) {
        const availW = Math.max(120, containerW - 12);
        const scale = Math.min(availW / this.canvasW, MAX_DISPLAY_H / this.canvasH);
        return {
            w: Math.max(60, Math.round(this.canvasW * scale)),
            h: Math.max(60, Math.round(this.canvasH * scale)),
        };
    }

    totalHeight(width) {
        return this.measuredChromeH + this.displaySize(width).h;
    }

    layout() {
        const w = this.root.clientWidth;
        if (!w) return;
        const { w: cw, h: ch } = this.displaySize(w);
        const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
        this.canvas.style.width = `${cw}px`;
        this.canvas.style.height = `${ch}px`;
        const bw = Math.round(cw * dpr);
        const bh = Math.round(ch * dpr);
        if (this.canvas.width !== bw || this.canvas.height !== bh) {
            this.canvas.width = bw;
            this.canvas.height = bh;
        }
        // measure toolbar+status height so the node height fits content
        const chrome = this.root.offsetHeight - this.canvasWrap.offsetHeight;
        if (chrome > 40 && Math.abs(chrome - this.measuredChromeH) > 2) {
            this.measuredChromeH = chrome;
            this.refitNodeHeight();
        }
        this.render();
    }

    refitNodeHeight() {
        const node = this.node;
        if (node?.size) {
            // node.computeSize() prices the DOM widget at the node's
            // minimum width, not its actual width, so derive the
            // title/socket chrome from it and price the canvas at
            // the real width.  (Otherwise wide-aspect canvases
            // overflow the node frame.)
            const cs = node.computeSize();
            const chrome = cs[1] - this.totalHeight(cs[0]);
            const target = this.totalHeight(node.size[0]) + chrome;
            if (Math.abs(target - node.size[1]) > 2) {
                node.setSize([node.size[0], target]);
            }
        }
        this.layout();
    }

    // ------------------------------------------------------------ render
    render() {
        const ctx = this.ctx;
        const bw = this.canvas.width;
        const bh = this.canvas.height;
        if (!bw || !bh) return;
        const sx = bw / this.canvasW;
        const sy = bh / this.canvasH;

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        if (this.bg === "transparent") {
            const s = 10;
            for (let y = 0; y < bh; y += s) {
                for (let x = 0; x < bw; x += s) {
                    ctx.fillStyle = ((x / s + y / s) % 2 === 0) ? "#3a3a3a" : "#2c2c2c";
                    ctx.fillRect(x, y, s, s);
                }
            }
        } else {
            ctx.fillStyle = this.bg;
            ctx.fillRect(0, 0, bw, bh);
        }

        ctx.setTransform(sx, 0, 0, sy, 0, 0);
        ctx.imageSmoothingEnabled = true;

        const u = this.underlay;
        if (u?.img && u.visible) {
            ctx.globalAlpha = u.opacity;
            ctx.drawImage(u.img, u.x, u.y, u.w, u.h);
            ctx.globalAlpha = 1;
        }
        ctx.drawImage(this.paintCanvas, 0, 0);

        // dim everything outside the output selection
        const sel = this.selection;
        ctx.fillStyle = "rgba(0,0,0,0.45)";
        ctx.fillRect(0, 0, this.canvasW, sel.y);
        ctx.fillRect(0, sel.y + sel.h, this.canvasW, this.canvasH - sel.y - sel.h);
        ctx.fillRect(0, sel.y, sel.x, sel.h);
        ctx.fillRect(sel.x + sel.w, sel.y, this.canvasW - sel.x - sel.w, sel.h);

        const lw = 1.5 / sx;
        ctx.lineWidth = lw;
        ctx.setLineDash([6 / sx, 4 / sx]);
        ctx.strokeStyle = "#fff";
        ctx.strokeRect(sel.x, sel.y, sel.w, sel.h);
        ctx.setLineDash([]);
        ctx.strokeStyle = "rgba(0,0,0,0.7)";
        ctx.lineWidth = lw / 2;
        ctx.strokeRect(sel.x, sel.y, sel.w, sel.h);

        if (this.tool === "select") this.drawHandles(sel, "#4a90c4", sx);
        if (this.tool === "move" && u?.img) {
            ctx.strokeStyle = "#e8a33d";
            ctx.lineWidth = lw;
            ctx.strokeRect(u.x, u.y, u.w, u.h);
            this.drawHandles(u, "#e8a33d", sx, true);
        }

        if (this.drag?.kind === "line") {
            const d = this.drag;
            ctx.save();
            ctx.lineCap = "round";
            ctx.lineWidth = this.brushSize;
            if (d.erase) {
                ctx.strokeStyle = "rgba(255,80,80,0.8)";
                ctx.setLineDash([8 / sx, 6 / sx]);
            } else {
                const [r, g, b] = hexToRgb(this.brushColor);
                ctx.strokeStyle = `rgba(${r},${g},${b},${this.brushOpacity})`;
            }
            ctx.beginPath();
            ctx.moveTo(d.start.x, d.start.y);
            ctx.lineTo(d.current.x, d.current.y);
            ctx.stroke();
            ctx.restore();
        }

        if ((this.tool === "brush" || this.tool === "eraser" ||
             this.tool === "line") && this.hover) {
            ctx.beginPath();
            ctx.arc(this.hover.x, this.hover.y, this.brushSize / 2, 0, Math.PI * 2);
            ctx.strokeStyle = "rgba(255,255,255,0.9)";
            ctx.lineWidth = lw;
            ctx.stroke();
            ctx.beginPath();
            ctx.arc(this.hover.x, this.hover.y, this.brushSize / 2, 0, Math.PI * 2);
            ctx.strokeStyle = "rgba(0,0,0,0.6)";
            ctx.lineWidth = lw / 2;
            ctx.stroke();
        }
    }

    handlePoints(r, cornersOnly = false) {
        const pts = [
            ["nw", r.x, r.y], ["ne", r.x + r.w, r.y],
            ["sw", r.x, r.y + r.h], ["se", r.x + r.w, r.y + r.h],
        ];
        if (!cornersOnly) {
            pts.push(
                ["n", r.x + r.w / 2, r.y], ["s", r.x + r.w / 2, r.y + r.h],
                ["w", r.x, r.y + r.h / 2], ["e", r.x + r.w, r.y + r.h / 2],
            );
        }
        return pts;
    }

    drawHandles(r, color, sx, cornersOnly = false) {
        const s = 9 / sx;
        this.ctx.fillStyle = color;
        this.ctx.strokeStyle = "#fff";
        this.ctx.lineWidth = 1 / sx;
        for (const [, hx, hy] of this.handlePoints(r, cornersOnly)) {
            this.ctx.fillRect(hx - s / 2, hy - s / 2, s, s);
            this.ctx.strokeRect(hx - s / 2, hy - s / 2, s, s);
        }
    }

    updateStatus() {
        const sel = this.selection;
        const hints = {
            brush: "ドラッグで描画 / 右ドラッグで消しゴム / ホイールで太さ",
            eraser: "ドラッグで消去",
            line: "ドラッグで直線 / Shiftで45度スナップ / 右ドラッグで消しゴム直線",
            fill: "クリックで領域を塗りつぶし / Shift+クリックで全面",
            move: "ドラッグで下絵移動 / 角で拡縮 / ホイールで拡縮",
            select: "ドラッグで出力範囲を選択 / 内側ドラッグで移動",
        };
        const u = this.underlay;
        const uName = u ? (u.source?.filename || "下絵あり") : "なし";
        this.status.textContent =
            `出力範囲: ${sel.x},${sel.y} ${sel.w}×${sel.h} | 下絵: ${uName} | ${hints[this.tool]}`;
        this.status.title = this.status.textContent;
    }

    syncControls() {
        for (const [tool, btn] of Object.entries(this.toolBtns)) {
            btn.classList.toggle("pc-active", tool === this.tool);
        }
        this.colorInput.value = this.brushColor;
        this.sizeInput.value = String(this.brushSize);
        this.sizeVal.textContent = String(this.brushSize);
        this.opacityInput.value = String(Math.round(this.brushOpacity * 100));
        this.canvasWInput.value = String(this.canvasW);
        this.canvasHInput.value = String(this.canvasH);
        this.snapInput.checked = this.snap8;
        const hasU = !!this.underlay;
        this.fitBtn.disabled = !hasU;
        this.removeUnderlayBtn.disabled = !hasU;
        this.underlayOpacity.disabled = !hasU;
        this.underlayVisible.disabled = !hasU;
        if (hasU) {
            this.underlayOpacity.value = String(Math.round(this.underlay.opacity * 100));
            this.underlayVisible.checked = this.underlay.visible;
        }
        if (this.bg === "transparent") {
            this.bgTransparent.checked = true;
        } else {
            this.bgTransparent.checked = false;
            this.bgColorInput.value = this.bg;
        }
        for (const [mode, btn] of Object.entries(this.pauseBtns)) {
            btn.classList.toggle("pc-active", mode === this.pauseMode);
        }
        this.banner.classList.toggle("pc-show", this.paused);
        this.undoBtn.disabled = this.undoStack.length === 0;
        this.redoBtn.disabled = this.redoStack.length === 0;
        this.canvas.style.cursor =
            this.tool === "move" ? "move" : "crosshair";
        this.updateStatus();
    }

    setTool(tool) {
        this.tool = tool;
        this.syncControls();
        this.render();
    }

    // ------------------------------------------------------- serialization
    serialize() {
        if (this.loading) return;
        const u = this.underlay;
        const state = {
            version: 1,
            canvas: { w: this.canvasW, h: this.canvasH },
            selection: { ...this.selection },
            bg: this.bg,
            pause_mode: this.pauseMode,
            paint: this.paintDataUrl,
            underlay: u ? {
                source: u.source,
                x: Math.round(u.x), y: Math.round(u.y),
                w: Math.round(u.w), h: Math.round(u.h),
                opacity: u.opacity, visible: u.visible,
            } : null,
        };
        this.stateWidget.value = JSON.stringify(state);
        this.node.setDirtyCanvas?.(true, true);
    }

    paintChanged() {
        this.paintDataUrl = this.paintCanvas.toDataURL("image/png");
        this.syncControls();
        this.render();
        this.serialize();
    }

    loadFromWidget() {
        let state = {};
        try {
            state = JSON.parse(this.stateWidget.value || "{}");
        } catch {
            state = {};
        }
        this.loading = true;
        try {
            this.canvasW = clamp(Math.round(state.canvas?.w) || DEFAULT_W, 16, 8192);
            this.canvasH = clamp(Math.round(state.canvas?.h) || DEFAULT_H, 16, 8192);
            const sel = state.selection || {};
            this.selection = this.clampSelection({
                x: sel.x ?? 0, y: sel.y ?? 0,
                w: sel.w ?? this.canvasW, h: sel.h ?? this.canvasH,
            });
            this.bg = typeof state.bg === "string" ? state.bg : "#ffffff";
            this.pauseMode = ["off", "pause", "resume"].includes(state.pause_mode)
                ? state.pause_mode : "pause";
            this.paused = false;
            this.paintDataUrl = state.paint || null;

            this.paintCanvas.width = this.canvasW;
            this.paintCanvas.height = this.canvasH;
            this.paintCtx.clearRect(0, 0, this.canvasW, this.canvasH);
            if (this.paintDataUrl) {
                const img = new Image();
                img.onload = () => {
                    this.paintCtx.drawImage(img, 0, 0);
                    this.render();
                };
                img.src = this.paintDataUrl;
            }

            this.underlay = null;
            if (state.underlay?.source) {
                const su = state.underlay;
                this.underlay = {
                    img: null,
                    source: su.source,
                    x: su.x ?? 0, y: su.y ?? 0,
                    w: su.w ?? this.canvasW, h: su.h ?? this.canvasH,
                    opacity: su.opacity ?? 0.6,
                    visible: su.visible !== false,
                };
                this.loadUnderlayImage(this.underlay, false);
            }
            this.undoStack = [];
            this.redoStack = [];
        } finally {
            this.loading = false;
        }
        this.syncControls();
        this.refitNodeHeight();
    }

    clampSelection(sel) {
        const x = clamp(Math.round(sel.x) || 0, 0, this.canvasW - 1);
        const y = clamp(Math.round(sel.y) || 0, 0, this.canvasH - 1);
        const w = clamp(Math.round(sel.w) || 1, 1, this.canvasW - x);
        const h = clamp(Math.round(sel.h) || 1, 1, this.canvasH - y);
        return { x, y, w, h };
    }

    // ------------------------------------------------------------ underlay
    underlayUrl(source) {
        if (source.kind === "dataurl") return source.dataUrl;
        const params = new URLSearchParams({
            filename: source.filename,
            subfolder: source.subfolder || "",
            type: source.type || "input",
        });
        if (source.type === "temp") params.set("rand", String(Date.now()));
        return api.apiURL(`/view?${params.toString()}`);
    }

    loadUnderlayImage(underlay, fit) {
        const img = new Image();
        img.onload = () => {
            underlay.img = img;
            if (fit || !underlay.w || !underlay.h) this.fitUnderlay();
            this.syncControls();
            this.render();
            this.serialize();
        };
        img.onerror = () => {
            this.status.textContent =
                `下絵を読み込めませんでした: ${underlay.source?.filename || ""}`;
        };
        img.src = this.underlayUrl(underlay.source);
    }

    fitUnderlay() {
        const u = this.underlay;
        if (!u?.img) return;
        const scale = Math.min(this.canvasW / u.img.naturalWidth,
            this.canvasH / u.img.naturalHeight);
        u.w = Math.round(u.img.naturalWidth * scale);
        u.h = Math.round(u.img.naturalHeight * scale);
        u.x = Math.round((this.canvasW - u.w) / 2);
        u.y = Math.round((this.canvasH - u.h) / 2);
    }

    setUnderlay(source, fit = true) {
        const prev = this.underlay;
        this.underlay = {
            img: null,
            source,
            x: prev?.x ?? 0, y: prev?.y ?? 0,
            w: prev?.w ?? 0, h: prev?.h ?? 0,
            opacity: prev?.opacity ?? 0.6,
            visible: true,
        };
        this.loadUnderlayImage(this.underlay, fit);
        this.syncControls();
    }

    async loadUnderlayFile(file) {
        // Primary path: upload into ComfyUI's input folder (like
        // LoadImage) and reference it by filename.  Fall back to an
        // embedded dataURL if the upload is unavailable.
        try {
            const form = new FormData();
            form.append("image", file);
            form.append("type", "input");
            form.append("subfolder", "paintcanvas");
            const resp = await api.fetchApi("/upload/image", {
                method: "POST",
                body: form,
            });
            if (!resp.ok) throw new Error(`upload ${resp.status}`);
            const data = await resp.json();
            this.setUnderlay({
                kind: "upload",
                filename: data.name,
                subfolder: data.subfolder || "paintcanvas",
                type: data.type || "input",
            });
            return;
        } catch (e) {
            console.warn("[PaintCanvas] underlay upload failed, embedding", e);
        }
        const reader = new FileReader();
        reader.onload = () => {
            this.setUnderlay({
                kind: "dataurl",
                filename: file.name,
                dataUrl: reader.result,
            });
        };
        reader.readAsDataURL(file);
    }

    loadPaintImageFile(file, mode = "canvas") {
        // Load an externally drawn picture into the PAINT layer.
        // Unlike the underlay this becomes part of the output and can
        // be painted over / erased like anything drawn here.
        //   mode "canvas": the canvas becomes the picture (size =
        //                  picture size, selection = whole canvas)
        //   mode "paste":  fit the picture into the current canvas
        //                  and composite it over the paint layer
        return new Promise((resolve) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                URL.revokeObjectURL(url);
                this.applyPaintImage(img, mode);
                resolve(true);
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                this.status.textContent =
                    `絵を読み込めませんでした: ${file.name || ""}`;
                resolve(false);
            };
            img.src = url;
        });
    }

    applyPaintImage(img, mode) {
        this.pushUndo();
        if (mode === "paste") {
            const scale = Math.min(this.canvasW / img.naturalWidth,
                this.canvasH / img.naturalHeight);
            const dw = Math.round(img.naturalWidth * scale);
            const dh = Math.round(img.naturalHeight * scale);
            const dx = Math.round((this.canvasW - dw) / 2);
            const dy = Math.round((this.canvasH - dh) / 2);
            this.paintCtx.drawImage(img, dx, dy, dw, dh);
            this.paintChanged();
            return;
        }
        const scale = Math.min(1, 8192 / img.naturalWidth,
            8192 / img.naturalHeight);
        const w = clamp(Math.round(img.naturalWidth * scale), 16, 8192);
        const h = clamp(Math.round(img.naturalHeight * scale), 16, 8192);
        this.canvasW = w;
        this.canvasH = h;
        this.paintCanvas.width = w;
        this.paintCanvas.height = h;
        this.paintCtx.clearRect(0, 0, w, h);
        this.paintCtx.drawImage(img, 0, 0, w, h);
        this.selection = { x: 0, y: 0, w, h };
        this.paintChanged();
        this.refitNodeHeight();
    }

    setPauseMode(mode) {
        this.pauseMode = mode;
        if (mode !== "resume") this.paused = false;
        this.syncControls();
        this.serialize();
    }

    async loadPauseImage(preview) {
        // Pull the stage-1 image the backend stopped with into the
        // paint layer (output side, unlike the underlay), then arm
        // resume so the next queue flows into stage 2.
        try {
            const resp = await api.fetchApi(
                `/view?${new URLSearchParams({
                    filename: preview.filename,
                    subfolder: preview.subfolder || "",
                    type: preview.type || "temp",
                    rand: String(Date.now()),
                }).toString()}`);
            if (!resp.ok) throw new Error(`view ${resp.status}`);
            const blob = await resp.blob();
            const file = new File([blob], preview.filename,
                { type: blob.type || "image/png" });
            await this.loadPaintImageFile(file, "canvas");
            this.paused = true;
            this.pauseMode = "resume";
            this.syncControls();
            this.serialize();
            return true;
        } catch (e) {
            console.warn("[PaintCanvas] pause image load failed", e);
            this.status.textContent =
                "一時停止画像が見つかりません（先に「一時停止する」で実行してください）";
            return false;
        }
    }

    async onPauseEvent(detail) {
        if (!detail?.image) return;
        const ok = await this.loadPauseImage(detail.image);
        if (!ok) return;
        try {
            app.canvas?.selectNode?.(this.node);
            app.canvas?.centerOnNode?.(this.node);
        } catch { /* cosmetic only */ }
    }

    onExecuted(message) {
        if (message?.pause_resumed) {
            // Edited image flowed into stage 2; arm the pause again
            // so the next fresh run stops here.
            this.paused = false;
            this.pauseMode = "pause";
            this.syncControls();
            this.serialize();
        }
        const preview = message?.underlay_preview?.[0];
        if (!preview) return;
        const sameSource = this.underlay?.source?.kind === "input" &&
            this.underlay.source.filename === preview.filename;
        this.setUnderlay({
            kind: "input",
            filename: preview.filename,
            subfolder: preview.subfolder || "",
            type: preview.type || "temp",
        }, !sameSource);
    }

    // -------------------------------------------------------------- history
    snapshot() {
        return {
            paint: this.paintCanvas.toDataURL("image/png"),
            w: this.canvasW, h: this.canvasH,
            selection: { ...this.selection },
        };
    }

    pushUndo() {
        this.undoStack.push(this.snapshot());
        if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
        this.redoStack = [];
        this.syncControls();
    }

    restoreSnapshot(snap) {
        this.canvasW = snap.w;
        this.canvasH = snap.h;
        this.selection = this.clampSelection(snap.selection);
        this.paintCanvas.width = snap.w;
        this.paintCanvas.height = snap.h;
        const img = new Image();
        img.onload = () => {
            this.paintCtx.clearRect(0, 0, snap.w, snap.h);
            this.paintCtx.drawImage(img, 0, 0);
            this.paintChanged();
            this.refitNodeHeight();
        };
        img.src = snap.paint;
    }

    undo() {
        const snap = this.undoStack.pop();
        if (!snap) return;
        this.redoStack.push(this.snapshot());
        this.restoreSnapshot(snap);
        this.syncControls();
    }

    redo() {
        const snap = this.redoStack.pop();
        if (!snap) return;
        this.undoStack.push(this.snapshot());
        this.restoreSnapshot(snap);
        this.syncControls();
    }

    resizeCanvas(w, h) {
        w = clamp(Math.round(w) || this.canvasW, 16, 8192);
        h = clamp(Math.round(h) || this.canvasH, 16, 8192);
        if (w === this.canvasW && h === this.canvasH) return;
        this.pushUndo();
        const old = document.createElement("canvas");
        old.width = this.canvasW;
        old.height = this.canvasH;
        old.getContext("2d").drawImage(this.paintCanvas, 0, 0);
        this.canvasW = w;
        this.canvasH = h;
        this.paintCanvas.width = w;
        this.paintCanvas.height = h;
        this.paintCtx.clearRect(0, 0, w, h);
        this.paintCtx.drawImage(old, 0, 0);
        this.selection = this.clampSelection(this.selection);
        this.paintChanged();
        this.refitNodeHeight();
    }

    // -------------------------------------------------------------- pointer
    toLogical(e) {
        const rect = this.canvas.getBoundingClientRect();
        return {
            x: (e.clientX - rect.left) / rect.width * this.canvasW,
            y: (e.clientY - rect.top) / rect.height * this.canvasH,
        };
    }

    hitHandle(p, r, cornersOnly = false) {
        const tol = Math.max(10, this.canvasW / this.canvas.clientWidth * 10);
        for (const [name, hx, hy] of this.handlePoints(r, cornersOnly)) {
            if (Math.abs(p.x - hx) <= tol && Math.abs(p.y - hy) <= tol) return name;
        }
        return null;
    }

    inside(p, r) {
        return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
    }

    snap(v) {
        return this.snap8 ? Math.round(v / 8) * 8 : Math.round(v);
    }

    onPointerDown(e) {
        if (e.button === 1) return; // let graph panning have middle button
        e.preventDefault();
        e.stopPropagation();
        this.canvas.focus();
        try { this.canvas.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
        const p = this.toLogical(e);

        if (this.tool === "brush" || this.tool === "eraser") {
            const erase = this.tool === "eraser" || e.button === 2;
            this.pushUndo();
            this.drag = { kind: "paint", erase, last: p };
            this.strokeSegment(p, p, e);
            this.render();
            return;
        }

        if (this.tool === "line") {
            this.pushUndo();
            this.drag = {
                kind: "line", erase: e.button === 2,
                start: p, current: p,
            };
            this.render();
            return;
        }

        if (this.tool === "fill") {
            this.pushUndo();
            if (e.shiftKey) {
                const [r, g, b] = hexToRgb(this.brushColor);
                this.paintCtx.save();
                this.paintCtx.fillStyle =
                    `rgba(${r},${g},${b},${this.brushOpacity})`;
                this.paintCtx.fillRect(0, 0, this.canvasW, this.canvasH);
                this.paintCtx.restore();
            } else {
                this.floodFill(p);
            }
            this.paintChanged();
            return;
        }

        if (this.tool === "move") {
            const u = this.underlay;
            if (!u?.img) return;
            const handle = this.hitHandle(p, u, true);
            if (handle) {
                this.drag = {
                    kind: "underlay-resize", handle,
                    start: p, orig: { ...u },
                    aspect: u.w / u.h,
                };
            } else if (this.inside(p, u)) {
                this.drag = { kind: "underlay-move", start: p, orig: { ...u } };
            }
            return;
        }

        if (this.tool === "select") {
            const handle = this.hitHandle(p, this.selection);
            if (handle) {
                this.drag = {
                    kind: "select-resize", handle,
                    start: p, orig: { ...this.selection },
                };
            } else if (this.inside(p, this.selection)) {
                this.drag = {
                    kind: "select-move", start: p,
                    orig: { ...this.selection },
                };
            } else {
                const anchor = {
                    x: clamp(this.snap(p.x), 0, this.canvasW),
                    y: clamp(this.snap(p.y), 0, this.canvasH),
                };
                this.drag = { kind: "select-new", anchor };
                this.selection = { x: anchor.x, y: anchor.y, w: 1, h: 1 };
                this.render();
            }
        }
    }

    onPointerMove(e) {
        const p = this.toLogical(e);
        this.hover = p;
        const d = this.drag;
        if (!d) {
            if (this.tool === "brush" || this.tool === "eraser" ||
                this.tool === "line") this.render();
            return;
        }
        e.preventDefault();

        if (d.kind === "line") {
            d.current = e.shiftKey
                ? this.snapAngle(d.start, p) : p;
            this.render();
        } else if (d.kind === "paint") {
            this.strokeSegment(d.last, p, e);
            d.last = p;
            this.render();
        } else if (d.kind === "underlay-move") {
            this.underlay.x = d.orig.x + (p.x - d.start.x);
            this.underlay.y = d.orig.y + (p.y - d.start.y);
            this.render();
        } else if (d.kind === "underlay-resize") {
            const o = d.orig;
            const fixedX = d.handle.includes("w") ? o.x + o.w : o.x;
            const fixedY = d.handle.includes("n") ? o.y + o.h : o.y;
            let w = Math.abs(p.x - fixedX);
            let h = w / d.aspect;
            if (Math.abs(p.y - fixedY) > h) {
                h = Math.abs(p.y - fixedY);
                w = h * d.aspect;
            }
            w = clamp(w, 16, this.canvasW * 4);
            h = w / d.aspect;
            this.underlay.w = w;
            this.underlay.h = h;
            this.underlay.x = d.handle.includes("w") ? fixedX - w : fixedX;
            this.underlay.y = d.handle.includes("n") ? fixedY - h : fixedY;
            this.render();
        } else if (d.kind === "select-move") {
            const o = d.orig;
            this.selection = this.clampSelection({
                x: this.snap(o.x + (p.x - d.start.x)),
                y: this.snap(o.y + (p.y - d.start.y)),
                w: o.w, h: o.h,
            });
            this.render();
            this.updateStatus();
        } else if (d.kind === "select-resize") {
            const o = d.orig;
            let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
            if (d.handle.includes("w")) x1 = this.snap(p.x);
            if (d.handle.includes("e")) x2 = this.snap(p.x);
            if (d.handle.includes("n")) y1 = this.snap(p.y);
            if (d.handle.includes("s")) y2 = this.snap(p.y);
            this.selection = this.clampSelection({
                x: Math.min(x1, x2), y: Math.min(y1, y2),
                w: Math.max(8, Math.abs(x2 - x1)),
                h: Math.max(8, Math.abs(y2 - y1)),
            });
            this.render();
            this.updateStatus();
        } else if (d.kind === "select-new") {
            const x = this.snap(p.x);
            const y = this.snap(p.y);
            this.selection = this.clampSelection({
                x: Math.min(d.anchor.x, x), y: Math.min(d.anchor.y, y),
                w: Math.max(8, Math.abs(x - d.anchor.x)),
                h: Math.max(8, Math.abs(y - d.anchor.y)),
            });
            this.render();
            this.updateStatus();
        }
    }

    onPointerUp(e) {
        if (!this.drag) return;
        const kind = this.drag.kind;
        const drag = this.drag;
        this.drag = null;
        if (kind === "line") {
            const end = e.shiftKey
                ? this.snapAngle(drag.start, this.toLogical(e))
                : drag.current;
            this.drag = { erase: drag.erase };  // strokeSegment reads this
            this.strokeSegment(drag.start, end, null);
            this.drag = null;
            this.paintChanged();
        } else if (kind === "paint") {
            this.paintChanged();
        } else {
            this.render();
            this.serialize();
            this.updateStatus();
        }
    }

    strokeSegment(a, b, e) {
        const ctx = this.paintCtx;
        const erase = this.drag?.erase;
        let size = this.brushSize;
        if (e?.pointerType === "pen" && e.pressure > 0) {
            size = Math.max(1, size * (0.25 + 0.75 * e.pressure));
        }
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.lineWidth = size;
        if (erase) {
            ctx.globalCompositeOperation = "destination-out";
            ctx.strokeStyle = `rgba(0,0,0,${this.brushOpacity})`;
            ctx.fillStyle = ctx.strokeStyle;
        } else {
            const [r, g, bl] = hexToRgb(this.brushColor);
            ctx.strokeStyle = `rgba(${r},${g},${bl},${this.brushOpacity})`;
            ctx.fillStyle = ctx.strokeStyle;
        }
        if (a.x === b.x && a.y === b.y) {
            ctx.beginPath();
            ctx.arc(a.x, a.y, size / 2, 0, Math.PI * 2);
            ctx.fill();
        } else {
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
        }
        ctx.restore();
    }

    snapAngle(start, p) {
        const dx = p.x - start.x;
        const dy = p.y - start.y;
        const dist = Math.hypot(dx, dy);
        if (!dist) return p;
        const step = Math.PI / 4;
        const angle = Math.round(Math.atan2(dy, dx) / step) * step;
        return {
            x: start.x + Math.cos(angle) * dist,
            y: start.y + Math.sin(angle) * dist,
        };
    }

    floodFill(p) {
        // Fill the connected region of similar colour on the paint
        // layer only (underlay/background are not considered).
        const w = this.canvasW;
        const h = this.canvasH;
        const sx = clamp(Math.floor(p.x), 0, w - 1);
        const sy = clamp(Math.floor(p.y), 0, h - 1);
        const img = this.paintCtx.getImageData(0, 0, w, h);
        const data = img.data;
        const seed = (sy * w + sx) * 4;
        const [fr, fg, fb] = hexToRgb(this.brushColor);
        const fa = Math.round(this.brushOpacity * 255);
        const target = [data[seed], data[seed + 1], data[seed + 2], data[seed + 3]];
        if (target[0] === fr && target[1] === fg &&
            target[2] === fb && target[3] === fa) return;
        const tol = 48;
        // Wide alpha tolerance so the antialiased fringe of existing
        // strokes is swallowed instead of left as a halo.  A
        // transparent target matches by alpha alone (fringe pixels
        // keep their stroke colour at low alpha).
        const matches = target[3] < 16
            ? (i) => data[i + 3] <= 160
            : (i) =>
                Math.abs(data[i] - target[0]) <= tol &&
                Math.abs(data[i + 1] - target[1]) <= tol &&
                Math.abs(data[i + 2] - target[2]) <= tol &&
                Math.abs(data[i + 3] - target[3]) <= 160;
        const visited = new Uint8Array(w * h);
        const stack = [sy * w + sx];
        visited[sy * w + sx] = 1;
        while (stack.length) {
            const idx = stack.pop();
            const x = idx % w;
            const y = (idx / w) | 0;
            // scanline span
            let x1 = x;
            while (x1 > 0 && !visited[y * w + x1 - 1] &&
                   matches((y * w + x1 - 1) * 4)) x1--;
            let x2 = x;
            while (x2 < w - 1 && !visited[y * w + x2 + 1] &&
                   matches((y * w + x2 + 1) * 4)) x2++;
            for (let xx = x1; xx <= x2; xx++) {
                const j = y * w + xx;
                visited[j] = 1;
                const i = j * 4;
                data[i] = fr; data[i + 1] = fg;
                data[i + 2] = fb; data[i + 3] = fa;
                for (const ny of [y - 1, y + 1]) {
                    if (ny < 0 || ny >= h) continue;
                    const nj = ny * w + xx;
                    if (!visited[nj] && matches(nj * 4)) {
                        visited[nj] = 1;
                        stack.push(nj);
                    }
                }
            }
        }
        this.paintCtx.putImageData(img, 0, 0);
    }

    onWheel(e) {
        const p = this.toLogical(e);
        if (this.tool === "brush" || this.tool === "eraser" ||
            this.tool === "line") {
            e.preventDefault();
            e.stopPropagation();
            const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
            this.brushSize = clamp(Math.round(this.brushSize * factor), 1, 512);
            this.syncControls();
            this.render();
        } else if (this.tool === "move" && this.underlay?.img) {
            e.preventDefault();
            e.stopPropagation();
            const u = this.underlay;
            const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
            const newW = clamp(u.w * factor, 16, this.canvasW * 4);
            const ratio = newW / u.w;
            u.x = p.x - (p.x - u.x) * ratio;
            u.y = p.y - (p.y - u.y) * ratio;
            u.w = newW;
            u.h *= ratio;
            this.render();
            this.serialize();
        }
    }

    onKeyDown(e) {
        const tag = e.target?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        const mod = e.ctrlKey || e.metaKey;
        if (mod && e.key.toLowerCase() === "z") {
            e.preventDefault();
            e.stopPropagation();
            if (e.shiftKey) this.redo(); else this.undo();
        } else if (mod && e.key.toLowerCase() === "y") {
            e.preventDefault();
            e.stopPropagation();
            this.redo();
        } else if (!mod) {
            const tools = { b: "brush", e: "eraser", l: "line", f: "fill",
                            g: "fill", m: "move", r: "select" };
            const tool = tools[e.key.toLowerCase()];
            if (tool) {
                e.preventDefault();
                e.stopPropagation();
                this.setTool(tool);
            } else if (e.key === "[" || e.key === "]") {
                e.preventDefault();
                e.stopPropagation();
                this.brushSize = clamp(
                    this.brushSize + (e.key === "]" ? 2 : -2), 1, 512);
                this.syncControls();
                this.render();
            }
        }
    }

    destroy() {
        this.resizeObserver?.disconnect();
    }
}

function setupNode(node) {
    const stateWidget = node.widgets?.find((w) => w.name === "state");
    if (!stateWidget) return;
    // Hide the raw JSON widget; the DOM UI below is the editor.
    stateWidget.hidden = true;
    stateWidget.computeSize = () => [0, -4];
    if (stateWidget.options) stateWidget.options.hidden = true;

    const ui = new PaintCanvasUI(node, stateWidget);
    node.paintCanvasUI = ui;

    const widget = node.addDOMWidget("paint_canvas_ui", "custom", ui.root, {
        serialize: false,
        hideOnZoom: false,
    });
    widget.computeSize = (width) => [width, ui.totalHeight(width || node.size[0])];

    const onConfigure = node.onConfigure;
    node.onConfigure = function (info) {
        onConfigure?.apply(this, arguments);
        ui.loadFromWidget();
    };
    const onExecuted = node.onExecuted;
    node.onExecuted = function (message) {
        onExecuted?.apply(this, arguments);
        ui.onExecuted(message);
    };
    const onRemoved = node.onRemoved;
    node.onRemoved = function () {
        ui.destroy();
        onRemoved?.apply(this, arguments);
    };

    node.setSize([640, node.computeSize()[1]]);
    // Fresh node: initialize from the default widget value.
    // Loaded node: onConfigure runs after this and reloads real state.
    requestAnimationFrame(() => ui.loadFromWidget());
}

app.registerExtension({
    name: "ComfyUI.PaintCanvas",
    async setup() {
        api.addEventListener("paintcanvas_pause", (e) => {
            const detail = e.detail || {};
            const graph = app.graph;
            const node = graph?.getNodeById?.(Number(detail.node_id)) ||
                graph?._nodes?.find(
                    (n) => String(n.id) === String(detail.node_id));
            node?.paintCanvasUI?.onPauseEvent(detail);
        });
    },
    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== NODE_NAME) return;
        const onNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            onNodeCreated?.apply(this, arguments);
            setupNode(this);
        };
    },
});
