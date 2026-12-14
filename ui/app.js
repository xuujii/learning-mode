"use strict";

const $ = (selector) => document.querySelector(selector);
const canvas = $("canvas");
const boardWidth = 900;
const boardHeight = 520;
const pen = canvas.getContext("2d");
const narration = $("#narration");
const sampleAudio = $("#voice-sample");
const palette = { ink: "#233128", blue: "#356492", red: "#bd462e" };
const paper = "#faf8ef";
const textLayouts = new WeakMap();
const textStyles = {
  gpu:[20,-67],ram:[20,-67],rack:[18,-76],switch:[18,-56],packet:[18,-41],
  matrix:[18,-61],scientist:[18,-76],puzzled:[18,-76],clock:[18,-58],queue:[18,-46],
  label: [23, 0],
  bubble: [17, 6],
  tile: [16, 6],
  chip: [18, -51],
  stack: [18, -41],
};
let lesson;
let silentLesson;
let courseId;
let activeVoice = "";
let pendingVoiceSeek = null;
let voicePacks = [];
let voiceRequest = 0;
let sampleRequest = 0;
let applyingVoice = false;
const samples = new Map();
let chapterButtons = [];
let drawingFrame;
let courseRequest = 0;
let activeChapter = -1;
let activeCaption = "";
let time = 0;
let playing = false;
let lastFrame = 0;

const unit = (value) => Math.max(0, Math.min(1, value));

function strokes(paths, progress) {
  const segments = paths.flatMap(path => path.slice(1).map((end, index) => {
    const start = path[index];
    return { start, end, length: Math.hypot(end[0] - start[0], end[1] - start[1]) };
  }));
  let remaining = progress * segments.reduce((sum, segment) => sum + segment.length, 0);
  let tip = null;
  for (const { start, end, length } of segments) {
    if (length === 0) continue;
    if (remaining <= 0) break;
    const fraction = unit(remaining / length);
    tip = [start[0] + (end[0] - start[0]) * fraction, start[1] + (end[1] - start[1]) * fraction];
    pen.beginPath();
    pen.moveTo(...start);
    pen.lineTo(...tip);
    pen.stroke();
    remaining -= length;
  }
  if (tip && progress > 0 && progress < 1) marker(tip);
}

function marker([x, y]) {
  pen.save();
  pen.translate(x, y);
  pen.rotate(-.76);
  pen.fillStyle = "#203128";
  pen.fillRect(1, -3, 28, 6);
  pen.fillStyle = "#b5cc83";
  pen.fillRect(22, -3, 7, 6);
  pen.restore();
}

function outline(x, y, right, bottom) {
  return [[x+2,y+1],[right-3,y],[right,bottom-3],[x,bottom],[x+2,y+1]];
}

function oval(x, y, rx, ry) {
  return Array.from({ length: 27 }, (_, index) => {
    const a = index / 26 * Math.PI * 2;
    return [x + Math.cos(a) * rx, y + Math.sin(a) * ry * (1 + .035 * Math.sin(a * 3))];
  });
}

const textFont = size => `bold ${size}px "Microsoft YaHei", "PingFang SC", sans-serif`;

function measuredWidth(value, size, limit) {
  pen.font = textFont(size);
  return Math.min(limit, pen.measureText(value).width);
}

function print({text, lines = [text], lineHeight = 0, x, y, size, width, box}, progress) {
  pen.save();
  pen.font = textFont(size);
  pen.textAlign = "center";
  if (progress < 1) {
    const bounds = box ?? textBox(x, y, width / 2 + 2, size, size * .35);
    pen.beginPath();
    pen.rect(bounds.left, bounds.top, (bounds.right - bounds.left) * progress, bounds.bottom - bounds.top);
    pen.clip();
  }
  lines.forEach((line, index) => pen.fillText(line, x, y + index * lineHeight, width + .1));
  pen.restore();
}

function textBox(x, y, halfWidth, above, below) {
  return {left: x - halfWidth, right: x + halfWidth, top: y - above, bottom: y + below};
}

function overlaps(a, b) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

const isAttached = action => action.kind === "bubble" || action.kind === "tile";

function cellForLabel(action, frames, dividers) {
  if (action.kind !== "label") return null;
  const {x,y} = action;
  const frame = frames.find(b => x > b.left && x < b.right && y > b.top && y < b.bottom);
  if (!frame) return null;
  const cell = {...frame};
  // A spanning divider is a table boundary. An arrow or an underline is not.
  for (const [a, b] of dividers) {
    if (Math.abs(a[0] - b[0]) <= 2 && Math.min(a[1],b[1]) <= frame.top + 3 &&
        Math.max(a[1],b[1]) >= frame.bottom - 3) {
      if (a[0] < x) cell.left = Math.max(cell.left, a[0]);
      else cell.right = Math.min(cell.right, a[0]);
    }
    if (Math.abs(a[1] - b[1]) <= 2 && Math.min(a[0],b[0]) <= frame.left + 3 &&
        Math.max(a[0],b[0]) >= frame.right - 3) {
      if (a[1] < y) cell.top = Math.max(cell.top, a[1]);
      else cell.bottom = Math.min(cell.bottom, a[1]);
    }
  }
  return cell;
}

function wrapText(text, maxWidth) {
  // Keep Latin words together when possible and allow breaks between Han glyphs.
  const lines = [];
  let line = "";
  for (const word of text.match(/[A-Za-z0-9_]+|[\s\S]/gu) ?? []) {
    if (word === "\n") {
      lines.push(line.trimEnd());
      line = "";
      continue;
    }
    if (line && pen.measureText(line + word).width > maxWidth) {
      lines.push(line.trimEnd());
      line = "";
    }
    for (const glyph of word) {
      if (line && pen.measureText(line + glyph).width > maxWidth) {
        lines.push(line.trimEnd());
        line = "";
      }
      if (line || glyph.trim()) line += glyph;
    }
  }
  if (line || !lines.length) lines.push(line.trimEnd());
  return lines;
}

function placeText(action, occupied, outlines, cell, routes) {
  const [normalSize, offset] = textStyles[action.kind];
  const attached = isAttached(action);
  const region = cell ?? {left: 0, right: boardWidth, top: 0, bottom: boardHeight};
  const pad = cell ? 3 : 5;
  const maxWidth = Math.max(1, Math.min(action.kind === "bubble" ? 122 : 440,
    region.right - region.left - 2 * pad - 4));
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const sizes = [...new Set([normalSize, Math.floor(normalSize * .85), Math.max(12, Math.floor(normalSize * .7))])];
  const variants = sizes.map(size => {
    pen.font = textFont(size);
    let lines = wrapText(action.text, maxWidth);
    const lineHeight = Math.ceil(size * 1.18);
    let metrics = lines.map(line => pen.measureText(line));
    const ascent = Math.ceil(Math.max(size * .72, ...metrics.map(m => m.actualBoundingBoxAscent)));
    const descent = Math.ceil(Math.max(size * .12, ...metrics.map(m => m.actualBoundingBoxDescent)));
    // A shallow single-row cell has room for one line only. Keep the entire string.
    if (cell && size === sizes.at(-1) &&
        ascent + descent + (lines.length - 1) * lineHeight + 2 * pad + 2 > region.bottom - region.top) {
      lines = [action.text.replace(/\s*\n\s*/g, " ")];
      metrics = [pen.measureText(lines[0])];
    }
    const width = Math.min(maxWidth, Math.max(1,...metrics.map(m => m.width)));
    const inkBelow = descent + (lines.length - 1) * lineHeight;
    const tileHalfWidth = Math.max(17, Math.ceil(width / 2) + 7);
    const innerHalfHeight = Math.max(action.kind === "bubble" ? 20 : 16, Math.ceil((ascent + inkBelow) / 2) + 5);
    const baselineFromCenter = (ascent - inkBelow) / 2;
    const halfWidth = action.kind === "bubble" ? 73 : action.kind === "tile" ? tileHalfWidth + 2 : width / 2 + 2;
    const above = attached ? innerHalfHeight + baselineFromCenter + 2 : ascent + 1;
    const below = attached ? innerHalfHeight - baselineFromCenter + (action.kind === "bubble" ? 13 : 2) : inkBelow + 1;
    return {size, width, lines, lineHeight, ascent, inkBelow, tileHalfWidth, innerHalfHeight,
      halfWidth, above, below, offset: attached ? baselineFromCenter : offset};
  });
  let fallback = null;
  let lowestPenalty = Infinity;
  const candidate = (dx, dy, spec) => {
    const {halfWidth,above,below,width,ascent,inkBelow} = spec;
    if (halfWidth * 2 + 2 * pad > region.right - region.left + .01 ||
        above + below + 2 * pad > region.bottom - region.top + .01) return null;
    const x = clamp(action.x + dx, region.left + pad + halfWidth, region.right - pad - halfWidth);
    const y = clamp(action.y + spec.offset + dy, region.top + pad + above, region.bottom - pad - below);
    const box = textBox(x, y, halfWidth, above, below);
    const glyphs = textBox(x, y, width / 2 + 2, ascent + 2, inkBelow + 2);
    const collisions = occupied.filter(other => overlaps(box, other)).length;
    const crossings = outlines.filter(path => path.some((point, index) =>
      index > 0 && crossesLine(glyphs, path[index - 1], point))).length;
    const traffic = routes.filter(route => routeCrossesBox(route, box)).length;
    const placed = {...spec, text: action.text, x, y, box, attached, crowded: !!(collisions || crossings)};
    if (!collisions && !crossings && !traffic) return placed;
    // If every spot is busy, keep a boxed label in its own cell.
    const penalty = collisions * 100 + crossings * 10 + traffic * 5 + (Math.abs(dx) + Math.abs(dy)) * .01;
    if (penalty < lowestPenalty) {
      lowestPenalty = penalty;
      fallback = placed;
    }
    return null;
  };
  const directions = [[0,1], [0,-1], [1,0], [-1,0], [1,1], [-1,1], [1,-1], [-1,-1]];
  for (const distance of [0, 8, 16, 26, 40, 60, 85, 125, 170]) {
    for (const [dx, dy] of distance ? directions : [[0,0]]) {
      for (const spec of variants) {
        const placed = candidate(dx * distance, dy * distance, spec);
        if (placed) return placed;
      }
    }
  }
  // Look beyond the eight rays for a free spot in a crowded diagram.
  if (fallback && !attached && !cell) {
    for (let radius=24; radius<=192; radius+=24) {
      for (let d=-radius+12; d<radius; d+=24) {
        for (const [dx,dy] of [[d,radius],[d,-radius],[radius,d],[-radius,d]]) {
          for (const spec of variants) {
            const placed = candidate(dx,dy,spec);
            if (placed) return placed;
          }
        }
      }
    }
  }
  return fallback;
}

function boundsOf(points, pad = 0) {
  if (!points.length) return null;
  return {
    left: Math.min(...points.map(p => p[0])) - pad,
    top: Math.min(...points.map(p => p[1])) - pad,
    right: Math.max(...points.map(p => p[0])) + pad,
    bottom: Math.max(...points.map(p => p[1])) + pad,
  };
}

function unionBounds(boxes) {
  return boundsOf(boxes.filter(Boolean).flatMap(b => [[b.left,b.top], [b.right,b.bottom]]));
}

function crossesLine(box, [x1,y1], [x2,y2]) {
  const left = Math.max(box.left, Math.min(x1,x2));
  const right = Math.min(box.right, Math.max(x1,x2));
  if (left > right) return false;
  if (x1 === x2) return Math.min(y1,y2) <= box.bottom && Math.max(y1,y2) >= box.top;
  const start = mix(y1, y2, (left-x1)/(x2-x1));
  const end = mix(y1, y2, (right-x1)/(x2-x1));
  return Math.min(start,end) <= box.bottom && Math.max(start,end) >= box.top;
}

function shapeFor(action, position) {
  const {kind} = action;
  if (kind === "label" || kind === "travel" || kind === "bar") return [];
  const shape = position?.attached ? {...action, x: position.x, y: position.y - position.offset} : action;
  return pathsFor(shape, position?.tileHalfWidth, position?.innerHalfHeight);
}

function routeCrossesBox(route, box) {
  const corridor = {left:box.left-route.half, right:box.right+route.half,
    top:box.top-18, bottom:box.bottom+18};
  return route.points.some((end, i) => i > 0 && crossesLine(corridor, route.points[i-1], end));
}

function travelHalfWidth(action) {
  return Math.max(16, Math.ceil(measuredWidth(action.text, 17, 160) / 2) + 6);
}

// A fixed offset for the entire trip avoids jumping as the label passes a node.
// Keep the logical path unchanged for follow-up questions.
function fitBadge(action, boxes) {
  const half = travelHalfWidth(action)+3;
  const fits = (dx,dy,path=action.points) => {
    const points=path.map(([x,y])=>[x+dx,y+dy]);
    return points.every(([x,y])=>x>=half && x<=900-half && y>=18 && y<=502)
      && !boxes.some(box=>routeCrossesBox({points,half},box));
  };
  if (fits(0,0)) return action.points;
  for (let r=6;r<=96;r+=6) {
    for (let d=0;d<=r;d+=6) {
      for (const sign of [-1,1]) {
        for (const offset of [[d,-r],[-d,r],[r,d],[-r,-d]]) {
          const [dx,dy]=offset.map(v=>v*sign);
          if (fits(dx,dy)) return action.points.map(([x,y])=>[x+dx,y+dy]);
        }
      }
    }
  }
  // A long route may have a clear start and end but cross a single table cell.
  // Move only the obstructed segment, leaving the other turns in place.
  for(let r=6;r<=60;r+=6) {
    for(let i=1;i+2<action.points.length;i++) {
      for(const [dx,dy] of [[0,r],[0,-r],[r,0],[-r,0]]) {
        const moved=action.points.map(([x,y],j)=>j===i||j===i+1?[x+dx,y+dy]:[x,y]);
        if(fits(0,0,moved)) return moved;
      }
    }
  }
  return action.points;
}

function badgePosition(action, progress, layout) {
  return travelPosition(layout.pictures.get(action).badgePath,progress);
}

function drawMotion(action, progress, layout, labels) {
  if (progress>=1 || action.frozen_progress) return;
  const [x,y]=badgePosition(action,progress,layout);
  const [u,v]=badgePosition(action,Math.max(0,progress-.22),layout);
  const length=Math.hypot(u-x,v-y);
  if (length<travelHalfWidth(action)+12) return;
  const end=travelHalfWidth(action)+5;
  const heading=Math.atan2(v-y,u-x);
  const visible = (a,b) => !labels.some(label=>crossesLine(label.position.box,a,b));
  pen.save();
  pen.globalAlpha *= .52;
  pen.lineWidth=2.4;
  for(const d of [-6,0,6]) {
    const point = t=>[x+t*Math.cos(heading)-d*Math.sin(heading),y+t*Math.sin(heading)+d*Math.cos(heading)];
    const from=point(end), to=point(Math.min(length,end+(d ? 21 : 36)));
    if(visible(from,to)) strokes([[from,to]],1);
  }
  pen.restore();
}

function boardLayout(plan, chapter, focused = false) {
  if (textLayouts.has(chapter)) return textLayouts.get(chapter);
  const positions = new WeakMap();
  const pictures = new WeakMap();
  const occupied = [];
  const outlines = [];
  const sections = [chapter];
  const actions = [...chapter.opening, ...chapter.beats.flatMap(beat => beat.actions)];
  const routes = actions.filter(a => a.kind === "travel")
    .map(a => ({points:a.points, half:travelHalfWidth(a)+3, id:a.object_id}));
  for (const action of actions) {
    if (action.kind === "bar") {
      occupied.push(boundsOf([[action.x,action.y], ...action.points], 11));
      continue;
    }
    if (action.text && (action.kind === "tile" || action.kind === "bubble")) continue;
    const paths = shapeFor(action);
    if (Object.hasOwn(objectDrawings, action.kind) || ["chip", "stack", "character"].includes(action.kind)) {
      occupied.push(boundsOf(paths.flat(), 3));
    } else {
      outlines.push(...paths);
    }
  }
  const labels = actions.filter(action => action.text && Object.hasOwn(textStyles, action.kind));
  const frames = actions.filter(a => a.kind === "box").map(a => boundsOf([[a.x,a.y],[a.toX,a.toY]]))
    .sort((a, b) => (a.right-a.left)*(a.bottom-a.top) - (b.right-b.left)*(b.bottom-b.top));
  const dividers = actions.filter(a => a.kind === "stroke").flatMap(a =>
    a.points.slice(1).map((point, index) => [a.points[index], point]));
  const cellByLabel = new Map(labels.map(a => [a, cellForLabel(a, frames, dividers)]));
  // Boxed labels have fewer choices than free annotations.
  const placementPriority = a => (cellByLabel.get(a) ? 2 : isAttached(a) ? 1 : 0);
  labels.sort((a, b) => placementPriority(b) - placementPriority(a));
  for (const action of labels) {
    const position = placeText(action, occupied, outlines, cellByLabel.get(action),
      routes.filter(r => !action.object_id || r.id !== action.object_id));
    if (position) {
      positions.set(action, position);
      occupied.push(position.box);
    }
  }
  for (const action of actions) {
    const position = positions.get(action);
    const paths = shapeFor(action, position);
    let shapeBounds = boundsOf(paths.flat(), 2);
    let badgePath;
    if (action.kind === "bar") shapeBounds = boundsOf([[action.x,action.y], ...action.points], 11);
    if (action.kind === "travel") {
      const boxes = labels.filter(a=>!action.object_id || a.object_id!==action.object_id)
        .map(a=>positions.get(a)?.box).filter(Boolean);
      badgePath = fitBadge(action,boxes);
      const route = boundsOf(badgePath);
      const half = travelHalfWidth(action);
      shapeBounds = {left:route.left-half, right:route.right+half, top:route.top-16, bottom:route.bottom+16};
    }
    pictures.set(action,{paths,badgePath, bounds:unionBounds([shapeBounds, position?.box])});
  }
  const focus = new WeakMap(sections.map(section => [
    section, unionBounds(section.beats.flatMap(beat =>
      beat.actions.map(action => pictures.get(action).bounds))),
  ]));
  const layout = {positions,pictures,focus};
  textLayouts.set(chapter, layout);
  return layout;
}

const objectDrawings = {
  gpu: () => [outline(-65,-36,64,31), ...[-31,30].flatMap(x => [
    oval(x,-3,24,24),oval(x,-3,5,5),
    ...Array.from({length:6},(_,i)=>{
      const angle=i*Math.PI/3;
      return [[x+6*Math.cos(angle),-3+6*Math.sin(angle)],
        [x+16*Math.cos(angle+.35),-3+16*Math.sin(angle+.35)],
        [x+19*Math.cos(angle+.8),-3+19*Math.sin(angle+.8)]];
    })]), outline(-42,32,30,40), [[-71,-43],[-65,-43],[-65,40]]],
  ram: () => [outline(-70,-26,70,25), ...[-55,-25,5,35].map(x=>outline(x,-15,x+21,11)),
    ...Array.from({length:12},(_,i)=>[[-57+i*10,17],[-57+i*10,24]])],
  rack: () => [outline(-46,-60,46,58), ...[-49,-14,21].flatMap(y=>[
    outline(-36,y,36,y+24),oval(-25,y+12,3,3),[[-11,y+12],[25,y+12]]])],
  switch: () => [outline(-65,-21,65,24),[[-65,-21],[-46,-40],[53,-40],[65,-21]],
    ...[-54,-26,2,30].map(x=>outline(x,-10,x+19,9)),[[-45,25],[-45,40],[-13,40]]],
  packet: () => [outline(-38,-26,38,26),[[-36,-23],[0,4],[36,-23]],[[-36,25],[-10,-3]],[[36,25],[10,-3]]],
  matrix: () => [[[-36,-47],[-49,-47],[-49,47],[-36,47]],[[36,-47],[49,-47],[49,47],[36,47]],
    ...[-27,0,27].flatMap(x=>[-27,0,27].map(y=>outline(x-7,y-7,x+7,y+7)))],
  queue: () => [[[-63,-30],[-63,25],[62,25],[62,-30]],...[-54,-17,20].map(x=>outline(x,-17,x+30,17))],
  clock: () => [oval(0,0,41,41),[[0,-30],[0,0],[21,11]],...[0,1,2,3].map(i=>{
    const a=i*Math.PI/2;
    return [[34*Math.cos(a),34*Math.sin(a)],[40*Math.cos(a),40*Math.sin(a)]];
  })],
  scientist: () => [oval(0,-15,35,32),[[-32,-30],[-39,-54],[-12,-45],[3,-59],[24,-44],[38,-47],[34,-29]],
    oval(-14,-18,11,9),oval(14,-18,11,9),[[-3,-18],[3,-18]],[[-7,-4],[0,0],[10,-5]],
    [[-15,15],[-32,54],[31,54],[15,15]],[[21,28],[47,18],[58,-5]],[[50,5],[73,-49]],
    [[-23,33],[-42,23],[-38,14]]],
  puzzled: () => [oval(0,-11,35,33),[[-21,-21],[-11,-26]],[[10,-25],[21,-18]],
    [[-14,-13],[-14,-8]],[[15,-14],[15,-9]],[[-8,7],[0,2],[10,6]],
    [[-15,19],[-33,56],[33,56],[15,19]],[[22,35],[48,11],[33,-20]],
    [[40,-51],[49,-61],[61,-57],[64,-47],[53,-37],[53,-31]],[[53,-22],[53,-20]]],

  scissors: () => [oval(-31,-17,13,11), oval(-31,19,13,11), [[-19,-13],[2,0],[45,29],[35,25],[-18,11]],
    [[-19,14],[2,0],[44,-28],[31,-24],[-18,-10]], oval(2,0,3,3)],
  cart: () => [[[-56,-39],[-44,-40],[-33,20],[48,20],[54,12],[-29,12]],
    oval(-20,32,10,10), oval(33,32,10,10), [[-27,-19],[3,-23],[27,-16],[28,10],[-23,10],[-27,-19]],
    [[-26,-19],[-3,-12],[27,-16]],[[-3,-12],[-2,8]]],
  hourglass: () => [[[-32,-40],[32,-40],[34,-34],[-32,-34],[-32,-40]],
    [[-27,-33],[-20,-14],[-5,0],[-19,14],[-27,32]],[[26,-32],[19,-15],[5,0],[19,13],[27,32]],
    [[-32,33],[32,33],[33,40],[-33,40],[-32,33]],[[-17,-21],[17,-21],[0,-5],[-17,-21]],
    [[-19,28],[0,14],[19,28],[-19,28]],[[0,1],[0,7]]],
  document: () => [[[-30,-37],[10,-37],[30,-17],[30,37],[-30,37],[-30,-37]],
    [[10,-37],[10,-17],[30,-17]],[[-18,-5],[17,-5]],[[-18,7],[18,7]],[[-18,19],[5,19]]],
  crate: () => [[[-43,-21],[0,-37],[43,-21],[40,23],[0,38],[-41,22],[-43,-21]],
    [[-42,-20],[0,-4],[42,-20]],[[0,-4],[0,37]],[[-20,-29],[22,-12],[22,2]], [[-34,2],[-10,13]]],
  dial: () => [oval(0,0,39,39),oval(0,0,4,4),[[-23,-17],[-19,-13]],[[0,-29],[0,-23]],
    [[23,-18],[18,-14]],[[0,0],[19,-19]], [[-18,19],[16,19]]],
};

function pathsFor(action, tileHalfWidth = 17, innerHalfHeight) {
  const {kind, x, y, toX, toY, points} = action;
  if (Object.hasOwn(objectDrawings, kind)) {
    return objectDrawings[kind]().map(path => path.map(([dx, dy]) => [x + dx, y + dy]));
  }
  if (kind === "stroke") return [points];
  if (kind === "box") return [outline(x, y, toX, toY)];
  if (kind === "ring") return [oval((x+toX)/2, (y+toY)/2, Math.abs(toX-x)/2, Math.abs(toY-y)/2)];
  if (kind === "bubble") {
    const h = innerHalfHeight ?? 20;
    return [[[x-66,y-h],[x+66,y-h-1],[x+70,y+h-3],[x+17,y+h],
             [x+7,y+h+11],[x+3,y+h],[x-69,y+h-1],[x-66,y-h]]];
  }
  if (kind === "tile") {
    const h = innerHalfHeight ?? 16;
    return [outline(x-tileHalfWidth,y-h,x+tileHalfWidth,y+h)];
  }
  if (kind === "arrow") {
    const angle = Math.atan2(toY-y, toX-x);
    return [[[x,y],[toX,toY]], [-.5,.5].map(a => [
      toX - 16 * Math.cos(angle + a), toY - 16 * Math.sin(angle + a)
    ]).flatMap((p, i) => i ? [[toX,toY],p] : [p])];
  }
  if (kind === "chip") {
    return [outline(x-42,y-34,x+42,y+34), outline(x-25,y-19,x+25,y+19),
      ...[-22,0,22].flatMap(offset => [
        [[x-54,y+offset],[x-42,y+offset]], [[x+42,y+offset],[x+54,y+offset]],
        [[x+offset,y-44],[x+offset,y-34]], [[x+offset,y+34],[x+offset,y+44]]
      ])];
  }
  if (kind === "stack") {
    return [outline(x-56,y-34,x+56,y-14), outline(x-54,y-11,x+54,y+9),
      outline(x-51,y+12,x+51,y+32), [[x-41,y-24],[x-28,y-24]]];
  }
  const face = oval(x,y,37,32);
  return [face, [[x-35,y-11],[x-42,y-33],[x-16,y-26],[x-2,y-41],[x+16,y-28],[x+34,y-22]],
    [[x-15,y-4],[x-15,y+1]], [[x+11,y-3],[x+11,y+2]],
    [[x-9,y+12],[x,y+18],[x+11,y+13]],
    [[x-16,y+31],[x-40,y+68],[x+39,y+69],[x+17,y+32]],
    [[x+26,y+45],[x+53,y+51],[x+61,y+33]],
    [[x-24,y+47],[x-52,y+53],[x-59,y+37]]];
}

function travelPosition(stops, progress) {
  const lengths = stops.slice(1).map(([x, y], i) => Math.hypot(x - stops[i][0], y - stops[i][1]));
  let distance = progress * lengths.reduce((sum, value) => sum + value, 0);
  let i = 0;
  while (i < lengths.length - 1 && distance > lengths[i]) distance -= lengths[i++];
  const fraction = unit(distance / (lengths[i] || 1));
  return [mix(stops[i][0], stops[i+1][0], fraction), mix(stops[i][1], stops[i+1][1], fraction)];
}

function drawAction(action, progress, layout, visibleText) {
  const picture = layout.pictures.get(action);
  pen.strokeStyle = palette[action.color];
  pen.fillStyle = palette[action.color];
  pen.lineWidth = action.kind === "box" ? 2.5 : 3.8;
  const { kind, text } = action;
  if (kind === "bar") {
    const tip = mix(action.points[0][0], action.points[1][0], progress);
    pen.save();
    pen.globalAlpha *= .78;
    pen.fillRect(action.x, action.y - 9, tip - action.x, 18);
    pen.restore();
    pen.fillRect(action.x - 1, action.y - 11, 2, 22);
    return;
  }
  if (kind === "travel") {
    if (progress === 1 && !action.object_id) return;
    drawMotion(action,progress,layout,visibleText);
    const [px, py] = badgePosition(action,progress,layout);
    const width = measuredWidth(text, 17, 160);
    const halfWidth = Math.max(16, Math.ceil(width / 2) + 6);
    const tag = textBox(px, py, halfWidth + 3, 18, 18);
    if (tag.left < 0 || tag.right > boardWidth || tag.top < 0 || tag.bottom > boardHeight ||
        visibleText.some(label => overlaps(tag, label.position.box))) {
      pen.beginPath();
      pen.arc(px, py, 5, 0, Math.PI * 2);
      pen.fill();
      return;
    }
    pen.fillStyle = "#f6d18a";
    pen.fillRect(px - halfWidth, py - 15, halfWidth * 2, 30);
    pen.strokeRect(px - halfWidth, py - 15, halfWidth * 2, 30);
    pen.fillStyle = palette[action.color];
    if (text) print({text, x: px, y: py + 6, size: 17, width}, 1);
    return;
  }
  if (kind !== "label") {
    const colors = {gpu:"#badbcf",ram:"#b8d4ba",rack:"#c9dce7",packet:"#f6d18a",
      switch:"#cde3da",scientist:"#f3d4b1",puzzled:"#f3d4b1",clock:"#f7dfb3",chip:"#cde3da", stack:"#cde3da", crate:"#f2d095", document:"#f4e4b9",
      character:"#f3d4b1", hourglass:"#f7dfb3", dial:"#cedeea", tile:"#dbe7eb"};
    if (colors[kind] && picture.paths[0] && progress > .55) {
      pen.save();
      pen.fillStyle = colors[kind];
      pen.globalAlpha *= unit((progress - .55) / .45);
      pen.beginPath();
      const silhouette = picture.paths[0];
      pen.moveTo(...silhouette[0]);
      silhouette.slice(1).forEach(point => pen.lineTo(...point));
      pen.closePath();
      pen.fill();
      pen.restore();
    }
    strokes(picture.paths, isAttached(action) ? unit(progress * 1.5) : progress);
  }
}

function resizeBoard() {
  const rect = canvas.getBoundingClientRect();
  // Fullscreen uses object-fit: contain, so letterbox space is outside the drawing.
  const fit = Math.min(rect.width / boardWidth, rect.height / boardHeight);
  if (fit <= 0) return;
  const scale = fit * window.devicePixelRatio;
  const width = Math.max(1, Math.round(boardWidth * scale));
  const height = Math.max(1, Math.round(boardHeight * scale));
  if (canvas.width === width && canvas.height === height) return;
  canvas.width = width;
  canvas.height = height;
  pen.setTransform(width / boardWidth, 0, 0, height / boardHeight, 0, 0);
  invalidate();
}

function watchPixelRatio() {
  const query = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  query.addEventListener("change", () => {
    resizeBoard();
    watchPixelRatio();
  }, {once:true});
}

function clearBoard() {
  pen.fillStyle = paper;
  pen.fillRect(0, 0, 900, 520);
  pen.fillStyle = "#e3e1d4";
  for (let x = 14; x < 900; x += 21) {
    for (let y = 12; y < 520; y += 21) pen.fillRect(x, y, 1.3, 1.3);
  }
  pen.lineCap = "round";
  pen.lineJoin = "round";
}

const mix = (a, b, amount) => a + (b - a) * amount;
const wholeBoard = [450, 260, 100];
const actionWeight = action => action.kind === "travel" ? 4 : ["character", "bar"].includes(action.kind) ? 2 : 1;

const pageCache = new WeakMap();
let reviewSheet = 0;
let enlargedPage = null;
let reviewGridKey = "";
let shotReference = "";
const cueClocks = new WeakMap();
const sheetSize = 8;

function lessonPages(plan) {
  if (pageCache.has(plan)) return pageCache.get(plan);
  const pages = [];
  let inherited = plan.opening ?? [];
  const legacyShared = plan.continuous && !plan.paged && !plan.focus_chapters;
  for (const chapter of plan.chapters) {
    for (const [index, beat] of chapter.beats.entries()) {
      if (!index || beat.new_page) {
        pages.push({title: beat.page_title || chapter.title, beats: [],
          opening: !beat.new_page && (!pages.length || (legacyShared && !index)) ? inherited : []});
      }
      pages.at(-1).beats.push(beat);
    }
    if (legacyShared) {
      const last = pages.at(-1);
      inherited = [...last.opening, ...last.beats.flatMap(b => b.actions.filter(a => a.kind !== "travel" || a.object_id))];
    }
  }
  pageCache.set(plan, pages);
  return pages;
}

// A spoken track supplies measured clause starts. Silent and older tracks use the text as a clock.
function actionClock(beat) {
  if (cueClocks.has(beat)) return cueClocks.get(beat);
  const text = beat.narration || beat.caption;
  const end = Math.max(.1, beat.speechEnd ?? (beat.duration - (beat.hold_seconds || 0)));
  const groups = new Map();
  for (const action of beat.actions) {
    const cue = action.cue || "";
    if (!groups.has(cue)) groups.set(cue, []);
    groups.get(cue).push(action);
  }
  const names = [...groups.keys()].sort((a,b) => (a ? text.indexOf(a) : -1) - (b ? text.indexOf(b) : -1));
  const intro = beat.map_seconds || 0;
  const onset = cue => cue ? (beat.anchors?.[cue] ??
    intro + (end-intro) * Math.max(0,text.indexOf(cue)) / Math.max(1,text.length)) : intro;
  const clock = new Map();
  names.forEach((cue,index) => {
    // An unanchored setup and a cue at character zero share the same speech onset.
    const setup = names[0] === "" && names.length>1 && onset(names[1])-intro<.24;
    const boundary = setup ? intro + ((names.length>2 ? onset(names[2]) : end)-intro)*.28 : 0;
    const start = setup && index===1 ? boundary : onset(cue);
    const stop = setup && index===0 ? boundary : index + 1 < names.length ? onset(names[index+1]) : end;
    const available = Math.max(.01, stop - start);
    const span = cue ? available * .86 : beat.speechEnd && names.length === 1
      ? available * .88 : Math.min(beat.reveal, available || .55);
    const group = groups.get(cue);
    const total = group.reduce((sum,a) => sum + actionWeight(a), 0);
    let cursor = start;
    for (const action of group) {
      const duration = span * actionWeight(action) / total;
      clock.set(action, {start:cursor, duration});
      cursor += duration;
    }
  });
  cueClocks.set(beat, clock);
  return clock;
}

function pageEntries(page, current, moment, complete) {
  const entries = page.opening.map(action => ({action, progress:action.frozen_progress ?? 1}));
  for (const beat of page.beats.slice(0,current+1)) {
    const clock = actionClock(beat);
    for (const action of beat.actions) {
      const tick = clock.get(action);
      const progress = complete ? 1 : unit((moment - beat.start - tick.start) / tick.duration);
      entries.push({action, progress});
    }
  }
  return entries;
}

function visibleEntries(entries) {
  const latest = new Map();
  for (const entry of entries) {
    if (entry.action.object_id && entry.progress > 0) latest.set(entry.action.object_id, entry);
  }
  return entries.filter(entry => entry.progress > 0 &&
    (!entry.action.object_id || latest.get(entry.action.object_id) === entry));
}

function auditLayout(plan) {
  const issues = new Set();
  let frames = 0;
  for (const [pi, page] of lessonPages(plan).entries()) {
    const layout = boardLayout(plan, page, true);
    for (const [bi, beat] of page.beats.entries()) {
      const note = message => issues.add(`第${pi+1}页第${bi+1}幕 · ${message}`);
      const moments = new Set([beat.duration]);
      for (const tick of actionClock(beat).values()) {
        for (const t of [.1,.5,.9,1]) moments.add(Math.min(beat.duration, tick.start + t * tick.duration));
      }
      for (const moment of moments) {
        frames++;
        const visible = visibleEntries(pageEntries(page, bi, beat.start + moment, false));
        const labels = [];
        for (const {action, progress} of visible) {
          if (!action.text || !Object.hasOwn(textStyles, action.kind) ||
              (action.kind !== "label" && progress <= .6)) continue;
          const p = layout.positions.get(action);
          if (!p || p.crowded) note(`「${action.text}」排版空间不足`);
          if (p) labels.push(p);
        }
        for (const {action, progress} of visible) {
          if (action.kind !== "travel" || (progress === 1 && !action.object_id)) continue;
          const [x,y] = badgePosition(action,progress,layout);
          const tag = textBox(x, y, travelHalfWidth(action)+3, 18, 18);
          if (tag.left < 0 || tag.right > boardWidth || tag.top < 0 || tag.bottom > boardHeight)
            note(`移动物件「${action.text}」碰到边缘`);
          for (const label of labels) if (overlaps(tag, label.box)) note(`移动路径穿过「${label.text}」`);
        }
      }
    }
  }
  return {frames, issues:[...issues]};
}

function paintPage(page, current, moment, area, complete = false) {
  const layout = boardLayout(lesson, page, true);
  const entries = pageEntries(page, current, moment, complete);
  const visible = visibleEntries(entries);
  // Reserve the complete shot before its first stroke to keep the camera steady.
  const bounds = unionBounds(entries.map(({action}) => layout.pictures.get(action).bounds));
  if (!bounds) return;
  const scale = Math.min(2.4 * area.w / 900, area.w / (bounds.right - bounds.left + 48),
    area.h / (bounds.bottom - bounds.top + 42));
  pen.save();
  pen.beginPath();
  pen.rect(area.x, area.y, area.w, area.h);
  pen.clip();
  pen.translate(area.x + area.w / 2, area.y + area.h / 2);
  pen.scale(scale, scale);
  pen.translate(-(bounds.left + bounds.right) / 2, -(bounds.top + bounds.bottom) / 2);
  const labels = [];
  for (const {action, progress} of visible) {
    const position = layout.positions.get(action);
    const reveal = action.kind === "label" ? progress : unit((progress - .6) * 2.5);
    if (position && reveal > 0) labels.push({position, reveal, color: action.color});
  }
  for (const {action, progress} of visible) {
    if (progress > 0 && action.kind !== "label") drawAction(action, progress, layout, labels);
  }
  for (const {position, reveal, color} of labels) {
    pen.fillStyle = palette[color];
    print(position, reveal);
  }
  pen.restore();
}

function paintOverview(pages) {
  const sheets = Math.ceil(pages.length / sheetSize);
  reviewSheet = Math.max(0, Math.min(reviewSheet, sheets - 1));
  const group = pages.slice(reviewSheet * sheetSize, (reviewSheet + 1) * sheetSize);
  const cols = group.length === 1 ? 1 : group.length <= 4 ? 2 : group.length <= 6 ? 3 : 4;
  const rows = Math.ceil(group.length / cols);
  const w = 900 / cols, h = 520 / rows;
  const grid = $("#review-grid");
  grid.hidden = false;
  const key = reviewSheet + ":" + group.length;
  if (key !== reviewGridKey) {
    reviewGridKey = key;
    grid.style.gridTemplateColumns = "repeat(" + cols + ",1fr)";
    grid.style.gridTemplateRows = "repeat(" + rows + ",1fr)";
    grid.replaceChildren(...group.map((page, i) => {
      const button = document.createElement("button");
      button.type = "button";
      button.title = "放大 · " + page.title;
      button.setAttribute("aria-label", button.title);
      button.onclick = () => { enlargedPage = reviewSheet * sheetSize + i; invalidate(); };
      return button;
    }));
  }
  group.forEach((page, index) => {
    const x = index % cols * w, y = Math.floor(index / cols) * h;
    pen.fillStyle = palette.blue;
    pen.font = textFont(17);
    pen.textAlign = "center";
    pen.fillText(page.title, x + w / 2, y + 24, w - 26);
    paintPage(page, page.beats.length - 1, Infinity, {x:x+8,y:y+33,w:w-16,h:h-43}, true);
  });
  $("#review-label").textContent = (reviewSheet + 1) + " / " + sheets;
  $("#review-prev").disabled = reviewSheet === 0;
  $("#review-next").disabled = reviewSheet >= sheets - 1;
  $("#review-nav").hidden = sheets === 1;
}

function draw(timestamp = performance.now()) {
  drawingFrame = undefined;
  if (playing) {
    let next = time;
    if (activeVoice) {
      if (narration.readyState > 0 && pendingVoiceSeek === null) next = narration.currentTime;
    } else {
      next += Math.max(0, timestamp - lastFrame) / 1000 * Number($("#speed").value);
    }
    time = Math.min(lesson.duration, next);
    lastFrame = timestamp;
    if (time === lesson.duration) setPlaying(false);
  }
  clearBoard();
  if (!lesson) return;
  const chapterIndex = Math.max(0, lesson.chapters.findLastIndex(ch => ch.start <= time + .002));
  const chapter = lesson.chapters[chapterIndex];
  const pages = lessonPages(lesson);
  const preview = !$("#start").hidden;
  const pageIndex = preview ? 0 : Math.max(0, pages.findLastIndex(page => page.beats[0].start <= time + .002));
  const page = pages[pageIndex];
  const current = preview ? 0 : Math.max(0, page.beats.findLastIndex(beat => beat.start <= time + .002));
  const beat = page.beats[current];
  const finished = !preview && time >= lesson.duration - .015;
  let caption = beat.caption;
  const detail = finished && enlargedPage !== null ? pages[enlargedPage] : null;
  $("#review-grid").hidden = true;
  $("#review-detail").hidden = !detail;
  $("#ask-shot").hidden = playing || preview || finished;
  const intro = !finished && beat.map_seconds > 0 && time < beat.start + beat.map_seconds;
  mapShowing = mapOpen || (preview && lesson.chapters.length>1) || intro;
  $(".player").classList.toggle("map-view",mapShowing);
  $("#map").textContent = mapOpen ? "返回画面" : "知识图";
  $("#map-nav").hidden = !(mapShowing && pagesOfMap()>1 && (mapOpen || preview));
  if (mapShowing) {
    if (!mapOpen && !preview) mapSheet = Math.floor(chapterIndex/mapSize);
    mapSheet = Math.max(0,Math.min(mapSheet,pagesOfMap()-1));
    $("#map-count").textContent = (mapSheet+1) + " / " + pagesOfMap();
    $("#map-prev").disabled = !mapSheet;
    $("#map-next").disabled = mapSheet>=pagesOfMap()-1;
    $("#review-nav").hidden = $("#review-detail").hidden = $("#ask-shot").hidden = $("#ask-panel").hidden = true;
    mapRows = paintKnowledge(preview || finished ? -1 : chapterIndex,mapSheet,finished || mapOpen);
    caption = preview || mapOpen ? "点击章节，从这里开始" : chapter.title;
  } else if (detail) {
    $("#review-nav").hidden = true;
    paintPage(detail, detail.beats.length-1, Infinity, {x:0,y:0,w:900,h:520}, true);
    caption = detail.title;
  } else if (finished) {
    paintOverview(pages);
    caption = "分镜回顾";
  } else {
    enlargedPage = null;
    reviewSheet = 0;
    $("#review-nav").hidden = true;
    paintPage(page, current, time, {x:0,y:0,w:900,h:520}, preview);
  }
  if (playing && !mapShowing && chapter.prediction && !answered.has(chapterIndex)
      && beat === chapter.beats[0] && time - beat.start < (beat.map_seconds || 0) + .35) {
    answered.add(chapterIndex);
    setPlaying(false);
    $("#prompt").textContent = chapter.prediction;
    $("#guess").hidden = $("#predict").hidden = false;
  }
  const ref = [courseId,chapterIndex,chapter.beats.indexOf(beat),time,finished,playing].join("/");
  if (shotReference !== ref) $("#ask-panel").hidden = true;
  shotReference = ref;
  if (activeCaption !== caption) {
    $("#caption").textContent = caption;
    activeCaption = caption;
  }
  if (activeChapter !== chapterIndex) {
    chapterButtons.forEach((button, i) => button.setAttribute("aria-current", String(i === chapterIndex)));
    activeChapter = chapterIndex;
    updateStudy();
  }
  $("#quiz").hidden = !finished;
  $("#seek").value = time;
  $("#time").textContent = formatTime(time) + " / " + formatTime(lesson.duration);
  if (playing) invalidate();
}

function formatTime(seconds) {
  const whole = Math.floor(seconds);
  return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0");
}

function invalidate() {
  if (drawingFrame === undefined) drawingFrame = requestAnimationFrame(draw);
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || "课堂服务暂时不可用。");
  return data;
}

function play() {
  mapOpen = false;
  $("#predict").hidden = true;
  if (!lesson) return;
  stopPreview();
  $("#start").hidden = true;
  updateStudy();
  if (time >= lesson.duration) seekTo(0);
  setPlaying(true);
  if (activeVoice) {
    const request = voiceRequest;
    narration.play().catch(() => {
      if (request !== voiceRequest || !playing) return;
      setPlaying(false);
      $("#voice-status").textContent = "配音暂未播放，请再按一次播放。";
    });
  }
}

function setPlaying(value) {
  if (!value && playing) savePosition();
  if (!value) narration.pause();
  playing = value;
  lastFrame = performance.now();
  $("#play").textContent = playing ? "暂停" : time >= (lesson?.duration ?? Infinity) ? "重播" : "播放";
  invalidate();
}

function seekTo(seconds) {
  mapOpen = false;
  $("#predict").hidden = true;
  time = seconds;
  lastFrame = performance.now();
  if (activeVoice) {
    if (pendingVoiceSeek !== null || narration.readyState === 0) pendingVoiceSeek = seconds;
    else narration.currentTime = seconds;
  }
  invalidate();
}

function upgradeCourse(plan) {
  if (plan.continuous) return plan;
  let elapsed = 0;
  for (const chapter of plan.chapters) {
    chapter.start = elapsed;
    for (const beat of chapter.beats) {
      beat.caption = beat.narration || beat.caption;
      beat.start = elapsed;
      beat.reveal = Math.min(3.5, Math.max(.9, beat.actions.length * .23));
      beat.duration = beat.reveal + Math.max(2.4, [...beat.caption].length / 7.5);
      elapsed += beat.duration;
    }
  }
  plan.duration = elapsed;
  return plan;
}

async function openCourse(id) {
  const request = ++courseRequest;
  const next = await fetchJson(`/lessons/${id}.json`);
  setCourse(id, next, request);
}

function articleLink(label, url) {
  const link = document.createElement("a");
  link.textContent = label;
  if (!URL.canParse(url)) return link;
  const target = new URL(url);
  if (["https:", "http:"].includes(target.protocol)) {
    link.href = target.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  return link;
}

function showTopicRequest() {
  const article = lesson?.article;
  const match = /^#topic-(\d+)$/.exec(location.hash);
  const number = match ? Number(match[1]) : 0;
  const topic = article?.topics[number - 1];
  $("#topic-request").hidden = !topic;
  $("#copy-status").textContent = "";
  if (!topic) return;
  $("#article-directory").open = true;
  $("#topic-prompt").value = `用白板漫画课堂接着讲网页系列 ${article.series_id} 的第 ${number} 课「${topic.question}」。`;
  $("#topic-request").scrollIntoView({block: "nearest"});
}

function showArticle(article) {
  $("#article-panel").hidden = !article;
  if (!article) return;
  const current = article.topics[article.topic_number - 1];
  const source = $("#article-source");
  source.replaceChildren(articleLink(article.title, article.url));
  for (const section of current.sections) {
    source.append(" · ", articleLink(section.title, section.url));
  }
  $("#article-note").textContent = article.reading_note || "";
  $("#article-note").hidden = !article.reading_note;
  $("#article-directory").hidden = article.topics.length < 2;
  $("#article-directory").open = article.topics.length > 1;
  $("#article-topics").replaceChildren(...article.topics.map((topic, index) => {
    const item = document.createElement("li");
    if (index + 1 === article.topic_number) {
      item.textContent = topic.question + "（本讲）";
    } else {
      const link = document.createElement("a");
      const page = index === 0 ? "index.html" : `topic-${index + 1}.html`;
      link.href = `../${article.series_id}/${page}`;
      link.textContent = topic.question;
      item.append(link);
      for (const section of topic.sections) {
        item.append(" · ", articleLink(section.title, section.url));
      }
    }
    return item;
  }));
  showTopicRequest();
}

window.addEventListener("hashchange", showTopicRequest);
$("#copy-topic").addEventListener("click", async () => {
  const prompt = $("#topic-prompt");
  prompt.focus();
  prompt.select();
  $("#copy-status").textContent = "已选中提问，可直接复制。";
  try {
    await navigator.clipboard.writeText(prompt.value);
    $("#copy-status").textContent = "已复制，可粘贴到 Codex。";
  } catch {
    // Browsers can restrict clipboard access for local files; the selection is ready.
  }
});

function setCourse(id, next, request = courseRequest) {
  if (request !== courseRequest) return;
  voiceRequest++;
  stopPreview();
  if (playing) setPlaying(false);
  courseId = id;
  reviewGridKey = "";
  enlargedPage = null;
  reviewSheet = 0;
  activeVoice = "";
  pendingVoiceSeek = null;
  applyingVoice = false;
  narration.removeAttribute("src");
  narration.load();
  $("#voice").value = voicePacks.find(pack => pack.ready)?.id ?? "";
  $("#voice-status").textContent = voiceStatus();
  time = 0;
  silentLesson = upgradeCourse(next);
  lesson = silentLesson;
  setPlaying(false);
  updateVoiceButtons();
  activeChapter = -1;
  activeCaption = "";
  $("#title").textContent = lesson.title;
  showArticle(lesson.article);
  $("#start").hidden = false;
  $("#start").disabled = false;
  $("#play").disabled = false;
  $("#seek").max = lesson.duration;
  $("#chapters").replaceChildren();
  chapterButtons = lesson.chapters.map((chapter, i) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const number = document.createElement("span");
    number.textContent = String(i + 1).padStart(2, "0");
    button.type = "button";
    button.append(number, document.createTextNode(chapter.title));
    button.onclick = () => jump(lesson.chapters[i].start);
    item.append(button);
    $("#chapters").append(item);
    return button;
  });
  const quiz = lesson.quiz;
  $("#question").textContent = quiz.question;
  $("#answer").textContent = "";
  $("#options").replaceChildren(...quiz.options.map((option, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-pressed", "false");
    button.textContent = option;
    button.onclick = () => {
      for (const choice of $("#options").children) choice.setAttribute("aria-pressed", String(choice === button));
      $("#retry-chapter").hidden = index === quiz.answer;
      $("#answer").textContent = (index === quiz.answer ? "答对了。 " : "再想一步。 ") + quiz.explanation;
    };
    return button;
  }));
  const downloads = $("#downloads");
  downloads.replaceChildren();
  if (!window.offlineLesson && next.media_files) {
    for (const file of next.media_files) {
      const link = document.createElement("a");
      link.href = "/media/" + id + "/" + encodeURIComponent(file);
      link.textContent = file === "lesson.mp4" ? "下载 MP4" : "知识图 " + file.match(/\d+/)?.[0];
      link.download = file;
      downloads.append(link);
    }
  }
  const track = window.offlineLesson ? window.offlineTrack : next.voice_track;
  if (track) {
    activeVoice = track.id || "embedded";
    switchTimeline(trackPlan(track), track.url);
    $("#voice-status").textContent = "当前语音 · " + track.label;
    updateVoiceButtons();
  } else if (next.voice_status?.message) {
    $("#voice-status").textContent = next.voice_status.message;
  }
  readStudy();
  if (window.offlineLesson && location.hash === "#layout-check") {
    const report = document.createElement("pre");
    report.id = "layout-report";
    report.textContent = JSON.stringify(auditLayout(lesson));
    document.body.append(report);
  }
  invalidate();
}

function jump(seconds) {
  seekTo(seconds);
  play();
}

function updateVoiceButtons() {
  const selection = $("#voice").value;
  const ready = voicePacks.some(pack => pack.id === selection && pack.ready);
  $("#preview-voice").disabled = !ready;
  $("#apply-voice").disabled = !lesson || applyingVoice || selection === activeVoice || (selection && !ready);
}

function voiceStatus() {
  if (window.offlineLesson) return "字幕版 · 在本机课堂的课程库可选团子 3.0 配音";
  const pack = voicePacks[0];
  if (!pack) return "当前仅字幕";
  if (activeVoice) return "当前语音 · " + pack.label;
  return pack.ready ? "当前仅字幕 · 可应用团子 3.0" : "配置 API Key 后可用团子 3.0";
}

function listVoices(packs) {
  voicePacks = packs;
  $("#voice").replaceChildren(new Option("仅字幕", ""), ...packs.map(pack => new Option(pack.label, pack.id)));
  $("#voice").value = activeVoice || packs.find(pack => pack.ready)?.id || "";
  $("#voice-status").textContent = voiceStatus();
  updateVoiceButtons();
}

function requestVoice(key, id) {
  return fetchJson("/api/voice", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Classroom-Token": $('meta[name="classroom-token"]').content,
    },
    body: JSON.stringify({ voice: key, lesson: id }),
  });
}

function stopPreview() {
  sampleRequest++;
  sampleAudio.pause();
  $("#preview-voice").textContent = "试听";
}

async function previewVoice() {
  const key = $("#voice").value;
  if (!key) return;
  if (!sampleAudio.paused) {
    stopPreview();
    return;
  }
  setPlaying(false);
  const request = ++sampleRequest;
  $("#preview-voice").textContent = "准备中…";
  try {
    let url = samples.get(key);
    if (!url) {
      url = (await requestVoice(key, null)).url;
      samples.set(key, url);
    }
    if (request !== sampleRequest) return;
    sampleAudio.src = url;
    await sampleAudio.play();
    if (request === sampleRequest) $("#preview-voice").textContent = "停止试听";
  } catch (error) {
    if (request === sampleRequest) {
      $("#voice-status").textContent = error.message || "试听没有开始，请再点一次。";
      stopPreview();
    }
  }
}

function trackPlan(track) {
  const plan = structuredClone(silentLesson);
  let index = 0;
  for (const chapter of plan.chapters) {
    chapter.start = track.timings[index].start;
    for (const beat of chapter.beats) Object.assign(beat, track.timings[index++]);
  }
  plan.duration = track.duration;
  return plan;
}

function switchTimeline(next, url) {
  setPlaying(false);
  const currentBeats = lesson.chapters.flatMap(ch => ch.beats);
  const index = Math.max(0, currentBeats.findLastIndex(beat => beat.start <= time));
  const current = currentBeats[index];
  const target = next.chapters.flatMap(ch => ch.beats)[index];
  const fraction = unit((time - current.start) / current.duration);
  lesson = next;
  time = target.start + target.duration * fraction;
  $("#seek").max = lesson.duration;
  if (url) {
    pendingVoiceSeek = time;
    narration.src = url;
    narration.playbackRate = Number($("#speed").value);
  } else {
    pendingVoiceSeek = null;
    narration.removeAttribute("src");
    narration.load();
  }
  invalidate();
}

async function applyVoice() {
  const key = $("#voice").value;
  if (!lesson || applyingVoice || key === activeVoice) return;
  stopPreview();
  setPlaying(false);
  const request = ++voiceRequest;
  applyingVoice = true;
  updateVoiceButtons();
  try {
    if (!key) {
      activeVoice = "";
      switchTimeline(silentLesson);
      $("#voice-status").textContent = voiceStatus();
      return;
    }
    const pack = voicePacks.find(pack => pack.id === key);
    $("#voice-status").textContent = "正在准备" + pack.label + "的配音…";
    const track = await requestVoice(key, courseId);
    if (request !== voiceRequest) return;
    const next = trackPlan(track);
    activeVoice = key;
    switchTimeline(next, track.url);
    $("#voice-status").textContent = "当前语音 · " + pack.label;
  } catch (error) {
    if (request === voiceRequest) $("#voice-status").textContent = error.message;
  } finally {
    if (request === voiceRequest) {
      applyingVoice = false;
      updateVoiceButtons();
    }
  }
}

$("#voice-settings").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const input = $("#voice-key");
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const packs = await fetchJson("/api/voice-settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Classroom-Token": $('meta[name="classroom-token"]').content,
      },
      body: JSON.stringify({ apiKey: input.value }),
    });
    samples.clear();
    listVoices(packs);
    $("#voice-setup").open = false;
    $("#voice-status").textContent = "团子 3.0 已验证 · 新课自动配音";
  } catch (error) {
    $("#voice-status").textContent = error.message;
  } finally {
    input.value = "";
    button.disabled = false;
  }
});

async function library(active) {
  const courses = await fetchJson("/api/lessons");
  $("#library").replaceChildren(...courses.map(({ id,title }) => new Option(title, id)));
  $("#search").value = "";
  const selected = courses.some(course => course.id === active) ? active : courses[0]?.id;
  if (!selected) throw new Error("课程库为空。");
  $("#library").value = selected;
  await openCourse(selected);
}

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
$("#new-lesson").addEventListener("submit", async event => {
  event.preventDefault();
  $("#generate").disabled = true;
  $("#status").textContent = "正在编排故事和白板笔画…";
  try {
    const { id } = await fetchJson("/api/jobs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Classroom-Token": $('meta[name="classroom-token"]').content,
      },
      body: JSON.stringify({ topic: $("#topic").value, style: $("#style").value, known: knownConcepts().slice(0,10).map(t=>t.slice(0,50)) }),
    });
    while (true) {
      await delay(1100);
      const job = await fetchJson(`/api/jobs/${id}`);
      if (job.state === "error" || job.state === "missing") throw new Error(job.message || "本次生成已中断。");
      if (job.state === "done") {
        await library(id);
        $("#status").textContent = job.export_error || "新课已保存，可以开始播放。";
        break;
      }
    }
  } catch (error) {
    $("#status").textContent = error.message;
  } finally {
    $("#generate").disabled = false;
  }
});
$("#library").addEventListener("change", () => openCourse($("#library").value).catch(error => {
  $("#status").textContent = error.message;
}));
$("#start").addEventListener("click", play);
$("#play").addEventListener("click", () => playing ? setPlaying(false) : play());
$("#review-back").onclick = () => { enlargedPage = null; invalidate(); };
$("#review-replay").onclick = () => {
  if (enlargedPage === null) return;
  const start = lessonPages(lesson)[enlargedPage].beats[0].start;
  enlargedPage = null;
  jump(start);
};
$("#ask-shot").onclick = async () => {
  const ci = Math.max(0, lesson.chapters.findLastIndex(ch => ch.start <= time + .002));
  const chapter = lesson.chapters[ci];
  const bi = Math.max(0, chapter.beats.findLastIndex(b => b.start <= time + .002));
  const beat = chapter.beats[bi];
  const reference = courseId ? "课程编号 " + courseId + "，" : "";
  const fractions = beat.actions.map(action => {
    const tick = actionClock(beat).get(action);
    return Number(unit((time - beat.start - tick.start) / tick.duration).toFixed(5));
  });
  const prompt = `用白板漫画课堂接着讲《${lesson.title}》。${reference}第 ${ci+1} 章「${chapter.title}」第 ${bi+1} 幕，暂停于 ${formatTime(time)}，请传 action_progress=${JSON.stringify(fractions)}。字幕是「${beat.caption}」。我的问题是：`;
  const field = $("#ask-text");
  field.value = prompt;
  $("#ask-panel").hidden = false;
  field.focus();
  field.select();
  $("#ask-status").textContent = "可复制到 Codex，再补上你想问的问题。";
  try {
    await navigator.clipboard.writeText(prompt);
    $("#ask-status").textContent = "已复制。粘贴到 Codex，补上你的问题即可。";
  } catch { /* The prompt remains selected for manual copying. */ }
};
$("#review-prev").onclick = () => { reviewSheet--; invalidate(); };
$("#review-next").onclick = () => { reviewSheet++; invalidate(); };

const fullscreen = $("#fullscreen");
if (document.fullscreenEnabled) {
  fullscreen.hidden = false;
  fullscreen.addEventListener("click", async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await $(".player").requestFullscreen();
    } catch {
      fullscreen.hidden = true;
    }
  });
  document.addEventListener("fullscreenchange", () => {
    fullscreen.textContent = document.fullscreenElement ? "退出全屏" : "全屏";
  });
}

$("#seek").addEventListener("input", event => {
  if (!lesson) return;
  $("#start").hidden = true;
  const value = Number(event.target.value);
  seekTo(lesson.duration - value < Number(event.target.step) ? lesson.duration : value);
});
$("#speed").addEventListener("change", () => { narration.playbackRate = Number($("#speed").value); });
$("#voice").addEventListener("change", () => { stopPreview(); updateVoiceButtons(); });
$("#apply-voice").addEventListener("click", applyVoice);
$("#preview-voice").addEventListener("click", previewVoice);
sampleAudio.addEventListener("ended", stopPreview);
narration.addEventListener("loadedmetadata", () => {
  if (activeVoice && pendingVoiceSeek !== null) {
    narration.currentTime = pendingVoiceSeek;
    pendingVoiceSeek = null;
  }
});
narration.addEventListener("ended", () => {
  if (!activeVoice) return;
  time = lesson.duration;
  setPlaying(false);
});
narration.addEventListener("error", () => {
  if (!activeVoice || !narration.error) return;
  activeVoice = "";
  switchTimeline(silentLesson);
  $("#voice-status").textContent = "音轨暂时无法读取，可以继续看字幕。";
  updateVoiceButtons();
});
// Navigation works with either the silent or the recorded timeline.
let mapOpen = false, mapShowing = false, mapSheet = 0;
let answered = new Set(), progressRecord = {};
const mapSize = 5;
const pagesOfMap = () => Math.ceil(lesson.chapters.length / mapSize);
const studyKey = () => "classroom:v2:" + (courseId || lesson.title);
function rememberStudy() {
  if (!lesson) return;
  try { localStorage.setItem(studyKey(), JSON.stringify(progressRecord)); } catch {}
}
function knownConcepts() {
  return (lesson?.chapters || []).filter((_,i) => progressRecord[i]).map(ch => ch.title);
}
function readStudy() {
  mapShowing = mapOpen = false;
  mapSheet = 0;
  answered.clear();
  $("#predict").hidden = $("#retry-chapter").hidden = true;
  progressRecord = {};
  try { progressRecord = JSON.parse(localStorage.getItem(studyKey())) || {}; } catch {}
  updateStudy();
}
function studyButton(text, onClick) {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = text;
  el.onclick = onClick;
  return el;
}
function updateStudy() {
  const i = Math.max(0, activeChapter);
  const controls = $("#study");
  chapterButtons.forEach((el,k) => {
    el.querySelector(".known")?.remove();
    if (progressRecord[k]) {
      const mark = document.createElement("small");
      mark.className = "known";
      mark.textContent = "✓";
      el.append(mark);
    }
  });
  controls.replaceChildren(studyButton(progressRecord[i] ? "取消掌握" : "本章已掌握", () => {
    progressRecord[i] = !progressRecord[i];
    rememberStudy(); updateStudy(); invalidate();
  }));
  const next = lesson.chapters.findIndex((_,k) => !progressRecord[k]);
  if (next >= 0) controls.append(studyButton("复习未掌握", () => jump(lesson.chapters[next].start)));
  if (progressRecord.position > .01 && progressRecord.position < .99 && !$("#start").hidden)
    controls.append(studyButton("上次进度 " + formatTime(lesson.duration * progressRecord.position),
      () => jump(lesson.duration * progressRecord.position)));
}
function savePosition() {
  if (!lesson || !$("#start").hidden) return;
  progressRecord.position = time / lesson.duration;
  rememberStudy();
}
window.addEventListener("pagehide", savePosition);
function paintKnowledge(index, sheet, review = true) {
  pen.save();
  pen.textBaseline = "middle";
  function write(text,x,y,w,size,color,weight=600) {
    pen.fillStyle = color;
    pen.font = weight + " " + size + 'px "Microsoft YaHei", sans-serif';
    pen.textAlign = "left";
    pen.fillText(text, x,y,w);
  }
  write(lesson.title,44,49,658,32,palette.ink,700);
  write("学习路线   " + (sheet+1) + " / " + pagesOfMap(),714,50,158,18,palette.blue);
  const rows = lesson.chapters.slice(sheet*mapSize,(sheet+1)*mapSize);
  const gap = Math.min(102,360/rows.length);
  const first = 268-gap*(rows.length-1)/2;
  for (let j=0;j<rows.length;j++) {
    const i = sheet*mapSize+j, y=first+gap*j, ch=rows[j];
    const here = index === i;
    const ink = here ? "#11654d" : palette.ink;
    if (here) {
      pen.fillStyle = "#d8efdc";
      pen.beginPath(); pen.roundRect(30,y-31,838,62,16); pen.fill();
    }
    pen.strokeStyle = ink;
    pen.lineWidth = 2.6;
    if (j) strokes([[[73,y-gap+21],[72,y-21]]],1);
    strokes([oval(73,y,20,20),[[351,y],[382,y],[375,y-6]],[[382,y],[375,y+6]]],1);
    write(String(i+1).padStart(2,"0"),61,y+1,25,18,ink);
    write(ch.title,111,y,226,22,ink);
    const idea = !review && ch.prediction && i>=index
      ? ch.prediction : ch.takeaway || ch.beats.at(-1).caption;
    const lines = Array.from(idea);
    const n = lines.length > 24 ? Math.ceil(lines.length/2) : lines.length;
    write(lines.slice(0,n).join(""),403,y-(n<lines.length ? 12 : 0),441,19,ink,500);
    if (n<lines.length) write(lines.slice(n).join(""),403,y+12,441,19,ink,500);
  }
  pen.restore();
  return {first,gap,count:rows.length};
}
let mapRows;
canvas.addEventListener("click", event => {
  if (!mapShowing || !mapRows) return;
  const r = canvas.getBoundingClientRect(), s = Math.min(r.width/900,r.height/520);
  const x = (event.clientX-r.left-r.width/2)/s+450, y=(event.clientY-r.top-r.height/2)/s+260;
  const j = Math.round((y-mapRows.first)/mapRows.gap);
  if (x>28 && x<870 && j>=0 && j<mapRows.count && Math.abs(y-mapRows.first-j*mapRows.gap)<33) {
    const first = lesson.chapters[mapSheet*mapSize+j].beats[0];
    jump(first.start+(first.map_seconds || 0));
  }
});
$("#map").onclick = () => {
  if (!lesson) return;
  setPlaying(false);
  mapOpen = !mapOpen;
  mapSheet = Math.floor(Math.max(activeChapter,0)/mapSize);
  $("#predict").hidden = true;
  invalidate();
};
$("#map-prev").onclick = () => { mapSheet--; invalidate(); };
$("#map-next").onclick = () => { mapSheet++; invalidate(); };
$("#search").oninput = event => {
  for (const option of $("#library").options)
    option.hidden = !option.text.toLowerCase().includes(event.target.value.trim().toLowerCase());
};
$("#reframe").onclick = async () => {
  const field = $("#ask-text");
  field.value = field.value.split("我的问题是：")[0] + "我的问题是：这个地方还没理解，换一个具体例子，放慢动作再讲一遍。";
  field.select();
  try {
    await navigator.clipboard.writeText(field.value);
    $("#ask-status").textContent = "已复制，粘贴到 Codex 续讲。";
  } catch { $("#ask-status").textContent = "请复制选中的内容到 Codex。"; }
};
$("#guess").onclick = () => {
  $("#prompt").textContent = lesson.chapters[activeChapter].reason;
  $("#guess").hidden = true;
};
$("#continue").onclick = () => play();
$("#retry-chapter").onclick = () => {
  const i = lesson.quiz.review_chapter || lesson.chapters.length;
  jump(lesson.chapters[i-1].start);
};
new ResizeObserver(resizeBoard).observe(canvas);
watchPixelRatio();
resizeBoard();
invalidate();
if (window.offlineLesson) {
  $("#new-lesson").hidden = true;
  $(".library").hidden = true;
  $("#voice").hidden = true;
  $(".voice-controls label").hidden = true;
  $("#preview-voice").hidden = true;
  $("#apply-voice").hidden = true;
  const directoryId = location.pathname.match(/\/comics\/([a-f0-9]{32})\//)?.[1];
  setCourse(window.offlineLessonId || directoryId || "", window.offlineLesson);
} else {
  library("gpu").catch(error => { $("#status").textContent = error.message; });
  fetchJson("/api/voices").then(listVoices).catch(() => {
    $("#voice-status").textContent = "语音包暂时无法读取";
  });
  $("#voice-setup").hidden = false;
}
