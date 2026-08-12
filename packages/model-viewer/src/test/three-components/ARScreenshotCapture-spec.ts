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

import '../renderer-gate.js';

import {expect} from 'chai';
import {Camera, DataTexture, RGBAFormat, Scene, UnsignedByteType, WebGLRenderer} from 'three';

import {ARScreenshotCapture, type XRCamera} from '../../three-components/ARScreenshotCapture.js';
import {Renderer} from '../../three-components/Renderer.js';

const MOCK_XR_CAMERA: XRCamera = {
  width: 64,
  height: 64
};

suite('ARScreenshotCapture', () => {
  let threeRenderer: WebGLRenderer;
  let capture: ARScreenshotCapture;

  setup(() => {
    threeRenderer = Renderer.singleton.threeRenderer;
    capture = new ARScreenshotCapture(threeRenderer);
  });

  teardown(() => {
    capture.dispose();
  });

  suite('when a capture is requested', () => {
    test(
        'rejects immediately if a capture is already in progress', async () => {
          const first = capture.requestCapture();

          try {
            await capture.requestCapture();
            expect(false).to.be.ok;
          } catch (e) {
            expect(true).to.be.ok;
          }

          capture.processFrame(new Scene(), new Camera(), null);
          await first;
        });
  });

  suite('when processing a frame', () => {
    test('resolves with null when rawCamera is null', async () => {
      const promise = capture.requestCapture();
      capture.processFrame(new Scene(), new Camera(), null);
      expect(await promise).to.be.null;
    });

    suite('with a rawCamera', () => {
      let originalGetCameraTexture:
          typeof WebGLRenderer.prototype.xr.getCameraTexture;

      setup(() => {
        originalGetCameraTexture =
            threeRenderer.xr.getCameraTexture.bind(threeRenderer.xr);
      });

      teardown(() => {
        (threeRenderer.xr as any).getCameraTexture = originalGetCameraTexture;
      });

      test(
          'resolves with null when no camera texture is available',
          async () => {
            (threeRenderer.xr as any).getCameraTexture = () => undefined;

            const promise = capture.requestCapture();
            capture.processFrame(new Scene(), new Camera(), MOCK_XR_CAMERA);
            expect(await promise).to.be.null;
          });

      test(
          'resolves with a JPEG Blob when a camera texture is available',
          async () => {
            const fakeTexture = new DataTexture(
                new Uint8Array([128, 128, 128, 255]),
                1,
                1,
                RGBAFormat,
                UnsignedByteType);
            fakeTexture.needsUpdate = true;
            (threeRenderer.xr as any).getCameraTexture = () => fakeTexture;

            const promise = capture.requestCapture();
            capture.processFrame(new Scene(), new Camera(), MOCK_XR_CAMERA);
            const result = await promise;

            expect(result).to.be.instanceOf(Blob);
            expect(result!.type).to.be.equal('image/jpeg');
          });
    });
  });

  suite('when disposed', () => {
    test('rejects a pending capture', async () => {
      const promise = capture.requestCapture();
      capture.dispose();

      try {
        await promise;
        expect(false).to.be.ok;
      } catch (e) {
        expect(true).to.be.ok;
      }
    });
  });
});
