/* @license
 * Copyright 2026 Google LLC. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0 (the 'License');
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an 'AS IS' BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {Camera, Mesh, PlaneGeometry, Scene, ShaderMaterial, SRGBColorSpace, WebGLRenderer, WebGLRenderTarget} from 'three';

const RAW_CAMERA_QUAD_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position, 1.0);
  }
`;

const RAW_CAMERA_QUAD_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D cameraTex;
  varying vec2 vUv;

  // The camera texture is already sRGB-encoded and the capture target stores
  // sRGB values as-is (no hardware encode), so texels pass through untouched.
  void main() {
    gl_FragColor = texture2D(cameraTex, vUv);
  }
`;

const RAW_CAMERA_QUAD_RENDER_ORDER = -999;
const SCREENSHOT_JPEG_QUALITY = 0.92;

// XRCamera is part of the Raw Camera Access API but absent from @types/webxr.
// TODO: remove once @types/webxr@>0.5.24 adds XRCamera.
export interface XRCamera {
  readonly width: number;
  readonly height: number;
}

// XRView.camera is part of the Raw Camera Access API but absent
// from @types/webxr.
// TODO: remove once @types/webxr@>0.5.24 adds XRView.camera.
export interface XRViewWithCamera extends XRView {
  readonly camera?: XRCamera;
}

export class ARScreenshotCapture {
  private cameraFeedQuad: Mesh|null = null;
  private cameraFeedMaterial: ShaderMaterial|null = null;
  private renderTarget: WebGLRenderTarget|null = null;
  private pendingCapture:
      {resolve: (blob: Blob|null) => void; reject: (error: Error) => void}|
      null = null;

  constructor(private readonly threeRenderer: WebGLRenderer) {
    const {mesh, material} = this.createCameraFeedQuad();
    this.cameraFeedQuad = mesh;
    this.cameraFeedMaterial = material;
  }

  requestCapture(): Promise<Blob|null> {
    if (this.pendingCapture != null) {
      return Promise.reject(
          new Error('AR screenshot capture is already in progress'));
    }
    return new Promise((resolve, reject) => {
      this.pendingCapture = {resolve, reject};
    });
  }

  processFrame(
      modelScene: Scene, sceneCamera: Camera, rawCamera: XRCamera|null): void {
    const pending = this.pendingCapture;
    if (pending == null) {
      return;
    }
    this.pendingCapture = null;

    if (rawCamera == null) {
      console.warn('No raw camera access for AR screenshot');
      pending.resolve(null);
      return;
    }

    this.capture(modelScene, sceneCamera, rawCamera)
        .then(pending.resolve, pending.reject);
  }

  dispose(): void {
    if (this.renderTarget != null) {
      this.renderTarget.dispose();
      this.renderTarget = null;
    }
    if (this.cameraFeedQuad != null) {
      this.cameraFeedQuad.geometry.dispose();
      this.cameraFeedQuad = null;
    }
    if (this.cameraFeedMaterial != null) {
      this.cameraFeedMaterial.dispose();
      this.cameraFeedMaterial = null;
    }
    if (this.pendingCapture != null) {
      this.pendingCapture.reject(new Error('ARScreenshotCapture was disposed'));
      this.pendingCapture = null;
    }
  }

  private createCameraFeedQuad(): {mesh: Mesh, material: ShaderMaterial} {
    const material = new ShaderMaterial({
      uniforms: {cameraTex: {value: null}},
      vertexShader: RAW_CAMERA_QUAD_VERTEX_SHADER,
      fragmentShader: RAW_CAMERA_QUAD_FRAGMENT_SHADER,
      depthTest: false,
      depthWrite: false,
    });

    const mesh = new Mesh(new PlaneGeometry(2, 2), material);
    mesh.frustumCulled = false;
    mesh.renderOrder = RAW_CAMERA_QUAD_RENDER_ORDER;

    return {mesh, material};
  }

  private async capture(
      modelScene: Scene, sceneCamera: Camera,
      rawCamera: XRCamera): Promise<Blob|null> {
    const renderer = this.threeRenderer;

    // TODO: remove the directive once @types/three fixes the signature;
    // compilation fails here (TS2578) when that happens.
    // @ts-expect-error -- @types/three mistypes the param as WebXRCamera
    const cameraTexture = renderer.xr.getCameraTexture(rawCamera);
    if (cameraTexture == null) {
      console.warn('No camera texture available for AR screenshot');
      return null;
    }

    const {width, height} = this.captureSize();
    this.ensureRenderTarget(width, height);
    this.cameraFeedMaterial!.uniforms.cameraTex.value = cameraTexture;

    modelScene.add(this.cameraFeedQuad!);
    const prevTarget = renderer.getRenderTarget();
    const wasXrEnabled = renderer.xr.enabled;
    try {
      // Three.js XR integration intercepts render() calls; disable temporarily
      // so the composite scene renders to the offscreen render target instead.
      renderer.xr.enabled = false;
      renderer.setRenderTarget(this.renderTarget);
      // Force GL write masks on, mirroring Shadow.render().
      renderer.state.buffers.color.setMask(true);
      renderer.state.buffers.depth.setMask(true);
      renderer.render(modelScene, sceneCamera);
    } finally {
      renderer.xr.enabled = wasXrEnabled;
      renderer.setRenderTarget(prevTarget);
      modelScene.remove(this.cameraFeedQuad!);
    }

    const pixels = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(
        this.renderTarget!, 0, 0, width, height, pixels);
    return pixelsToBlob(pixels, width, height);
  }

  /**
   * Capture at the XR framebuffer resolution — what the user sees on screen.
   * The page canvas is typically smaller and is not resized during AR.
   */
  private captureSize(): {width: number, height: number} {
    const layer = this.threeRenderer.xr.getBaseLayer();
    if (layer == null) {
      // No active session; fall back to the canvas size.
      const {width, height} = this.threeRenderer.domElement;
      return {width, height};
    }
    return 'framebufferWidth' in layer ?
        {width: layer.framebufferWidth, height: layer.framebufferHeight} :
        {width: layer.textureWidth, height: layer.textureHeight};
  }

  private ensureRenderTarget(width: number, height: number): void {
    if (this.renderTarget == null) {
      this.renderTarget = new WebGLRenderTarget(width, height, {
        colorSpace: SRGBColorSpace,
      });
      // Match the live XR framebuffer (three.js #23278): tone mapping and
      // shader-side sRGB encoding apply, and RGBA8 storage keeps blending in
      // sRGB space so the floor shadow captures at full strength.
      (this.renderTarget as WebGLRenderTarget & {
        isXRRenderTarget?: boolean
      }).isXRRenderTarget = true;
      this.renderTarget.texture.internalFormat = 'RGBA8';
      return;
    }
    if (this.renderTarget.width !== width ||
        this.renderTarget.height !== height) {
      this.renderTarget.setSize(width, height);
    }
  }
}

async function pixelsToBlob(
    pixels: Uint8Array, width: number, height: number): Promise<Blob|null> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  // readRenderTargetPixels returns pixels in OpenGL coords (origin at
  // bottom-left), so rows must be flipped for Canvas 2D (origin top-left).
  const imageData = ctx.createImageData(width, height);
  const rowBytes = width * 4;
  for (let y = 0; y < height; y++) {
    const srcOffset = (height - 1 - y) * rowBytes;
    imageData.data.set(
        pixels.subarray(srcOffset, srcOffset + rowBytes), y * rowBytes);
  }
  ctx.putImageData(imageData, 0, 0);
  return new Promise(
      (resolve) =>
          canvas.toBlob(resolve, 'image/jpeg', SCREENSHOT_JPEG_QUALITY));
}
