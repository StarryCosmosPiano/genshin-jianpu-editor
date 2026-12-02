// The local browser installer ships the editing and export engines without OCR.
import { recognitionEditionMessage } from "../common/edition";

function unavailable(): never { throw new Error(recognitionEditionMessage); }
export const agyAvailable = (): boolean => false;
export const recognizeImage: typeof import("./recognize").recognizeImage = unavailable;
export const recognizeMusicppDetailed: typeof import("./recognize").recognizeMusicppDetailed = unavailable;
export const recognizeMobilePages: typeof import("./mobile-recognize").recognizeMobilePages = unavailable;
export const renderRecognitionSvg: typeof import("./overlay").renderRecognitionSvg = unavailable;
export const renderRowPopup: typeof import("./overlay").renderRowPopup = unavailable;
export const renderHeaderPopup: typeof import("./overlay").renderHeaderPopup = unavailable;
