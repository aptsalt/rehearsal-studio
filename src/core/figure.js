// The stick figure: named 3D joints for an actor state, plus the OpenPose mapping used for control videos.
// Points are [x, height, y] in metres. "R" joints are the figure's own right side.

export function joints(st, time) {
  if (!st.change) return poseJoints(st, time);
  const {from, u} = st.change, still = from === "lie" || from === "sit" || from === "crouch" || from === "kneel";   // nobody walks while still down
  const a = poseJoints({...st, pose: from, moving: still ? false : st.moving}, time), b = poseJoints(st, time), J = {};
  for (const n in b) J[n] = a[n] ? b[n].map((v, i) => a[n][i] + (v - a[n][i]) * u) : b[n];
  return J;
}

function poseJoints(st, time) {
  const fx = Math.cos(st.face), fz = Math.sin(st.face), rx = -fz, rz = fx;
  const pt = (f, r, u) => [st.x + f * fx + r * rx, u, st.y + f * fz + r * rz];
  const walk = st.moving, ph = st.dist * (2 * Math.PI / 1.45), run = st.speed > 2.4;
  let pose = st.pose;
  if (walk && (pose === "sit" || pose === "crouch" || pose === "kneel" || pose === "lie")) pose = "stand";
  const J = {};
  const face = (headF, headU) => {
    J.head = pt(headF, 0, headU); J.nose = pt(headF + 0.11, 0, headU); J.noseTip = pt(headF + 0.2, 0, headU);
    for (const [s, n] of [[1, "R"], [-1, "L"]]) { J["eye" + n] = pt(headF + 0.09, s * 0.035, headU + 0.03); J["ear" + n] = pt(headF, s * 0.1, headU); }
  };

  if (pose === "lie") {                                   // on the back, head away from the facing direction
    J.hip = pt(0, 0, 0.14); J.neck = pt(-0.5, 0, 0.14);
    J.head = pt(-0.67, 0, 0.16); J.nose = pt(-0.67, 0, 0.27); J.noseTip = pt(-0.67, 0, 0.36);
    for (const [s, n] of [[1, "R"], [-1, "L"]]) {
      J["eye" + n] = pt(-0.64, s * 0.035, 0.25); J["ear" + n] = pt(-0.67, s * 0.1, 0.16);
      J["hip" + n] = pt(0, s * 0.1, 0.14); J["kn" + n] = pt(0.45, s * 0.11, 0.14); J["ft" + n] = pt(0.9, s * 0.12, 0.08);
      J["sh" + n] = pt(-0.46, s * 0.19, 0.14); J["el" + n] = pt(-0.2, s * 0.25, 0.1); J["ha" + n] = pt(0.05, s * 0.25, 0.1);
    }
    return J;
  }

  const hipH = pose === "sit" ? 0.5 : pose === "crouch" ? 0.48 : pose === "kneel" ? 0.5 : 0.94 + (walk ? 0.02 * Math.cos(2 * ph) : 0);
  const lean = pose === "crouch" ? 0.22 : walk ? (run ? 0.14 : 0.05) : 0;
  J.hip = pt(0, 0, hipH); J.neck = pt(lean, 0, hipH + 0.5);
  face(lean * 1.15, hipH + 0.67);

  for (const [s, n] of [[1, "R"], [-1, "L"]]) {
    const off = s > 0 ? Math.PI : 0;
    let knee, foot;                                         // legs
    if (pose === "sit") { knee = pt(0.45, s * 0.1, hipH); foot = pt(0.47, s * 0.1, 0); }
    else if (pose === "crouch") { knee = pt(0.34, s * 0.12, hipH + 0.08); foot = pt(0.1, s * 0.12, 0); }
    else if (pose === "kneel") { knee = pt(0.14, s * 0.1, 0.02); foot = pt(-0.3, s * 0.1, 0.05); }
    else if (walk) {
      const a = Math.sin(ph + off) * (run ? 0.75 : 0.45), bend = (run ? 1.0 : 0.6) * Math.max(0, Math.cos(ph + off));
      knee = pt(0.46 * Math.sin(a), s * 0.1, hipH - 0.46 * Math.cos(a));
      foot = [knee[0] + 0.46 * Math.sin(a - bend) * fx, Math.max(0, knee[1] - 0.46 * Math.cos(a - bend)), knee[2] + 0.46 * Math.sin(a - bend) * fz];
    } else { knee = pt(0, s * 0.11, hipH / 2); foot = pt(0, s * 0.12, 0); }
    J["hip" + n] = pt(0, s * 0.1, hipH); J["kn" + n] = knee; J["ft" + n] = foot;

    const shH = hipH + 0.46;                                // arms
    let el, hand;
    if (pose === "armsup") { el = pt(lean, s * 0.3, shH + 0.2); hand = pt(lean, s * 0.33, shH + 0.47); }
    else if (pose === "carry") { el = pt(lean + 0.08, s * 0.21, shH - 0.26); hand = pt(lean + 0.32, s * 0.13, shH - 0.24); }
    else if (pose === "point" && s > 0) { el = pt(lean + 0.28, s * 0.19, shH); hand = pt(lean + 0.54, s * 0.19, shH + 0.04); }
    else if (pose === "wave" && s > 0) { el = pt(lean, s * 0.33, shH + 0.04); hand = pt(lean, s * (0.33 + 0.1 * Math.sin(time * 8)), shH + 0.31); }
    else if (pose === "talk" && s > 0) { el = pt(lean + 0.06, s * 0.22, shH - 0.26); hand = pt(lean + 0.27, s * 0.16, shH - 0.14 + 0.05 * Math.sin(time * 7)); }
    else if (pose === "sit" || pose === "kneel") { el = pt(0.05, s * 0.21, shH - 0.26); hand = pt(0.3, s * 0.14, shH - 0.38); }
    else if (walk) {
      const a = -Math.sin(ph + off) * (run ? 0.8 : 0.4);
      el = pt(lean + 0.28 * Math.sin(a), s * 0.2, shH - 0.28 * Math.cos(a));
      hand = pt(lean + 0.28 * Math.sin(a) + 0.26 * Math.sin(a + 0.35), s * 0.2, shH - 0.28 * Math.cos(a) - 0.26 * Math.cos(a + 0.35));
    } else { el = pt(lean, s * 0.21, shH - 0.27); hand = pt(lean + 0.04, s * 0.2, shH - 0.52); }
    J["sh" + n] = pt(lean, s * 0.19, shH); J["el" + n] = el; J["ha" + n] = hand;
  }
  return J;
}

export const STICK_LINES = [
  ["hip", "neck"], ["hip", "hipL"], ["hipL", "knL"], ["knL", "ftL"], ["hip", "hipR"], ["hipR", "knR"], ["knR", "ftR"],
  ["neck", "shL"], ["shL", "elL"], ["elL", "haL"], ["neck", "shR"], ["shR", "elR"], ["elR", "haR"], ["nose", "noseTip"]
];

// OpenPose BODY-18 order, limbs and colours, as ControlNet-style pose preprocessors draw them.
export const OPENPOSE_ORDER = ["nose", "neck", "shR", "elR", "haR", "shL", "elL", "haL", "hipR", "knR", "ftR", "hipL", "knL", "ftL", "eyeR", "eyeL", "earR", "earL"];
export const OPENPOSE_NAMES = ["nose", "neck", "right_shoulder", "right_elbow", "right_wrist", "left_shoulder", "left_elbow", "left_wrist", "right_hip", "right_knee", "right_ankle", "left_hip", "left_knee", "left_ankle", "right_eye", "left_eye", "right_ear", "left_ear"];
export const OPENPOSE_LIMBS = [[1, 2], [1, 5], [2, 3], [3, 4], [5, 6], [6, 7], [1, 8], [8, 9], [9, 10], [1, 11], [11, 12], [12, 13], [1, 0], [0, 14], [14, 16], [0, 15], [15, 17]];
export const OPENPOSE_COLORS = [
  [255, 0, 0], [255, 85, 0], [255, 170, 0], [255, 255, 0], [170, 255, 0], [85, 255, 0], [0, 255, 0], [0, 255, 85], [0, 255, 170],
  [0, 255, 255], [0, 170, 255], [0, 85, 255], [0, 0, 255], [85, 0, 255], [170, 0, 255], [255, 0, 255], [255, 0, 170], [255, 0, 85]
];
