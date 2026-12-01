import { transformSync, version } from '@babel/core';
import asyncToGenerator from '@babel/plugin-transform-async-to-generator';
import asyncGenerators from '@babel/plugin-transform-async-generator-functions';
import type { AsyncLowerer } from './async-lowering';

/**
 * Babel's lowering of every async construct to generator code driven by promise reactions. This is
 * the transform the browser worker carries: it is synchronous, needs no WebAssembly, and was the
 * one that agreed with native async on every case of the differential suite the lowering was
 * checked against (esbuild and SWC each differ on an early `break` out of `for await` and, for
 * SWC, on `await super.m()` inside an async arrow). `retainLines` keeps the lines of a lowered
 * file close to the lines of its source, so a stack frame still points near the code it names.
 */
export function createBabelLowerer(): AsyncLowerer {
    const lowerer: AsyncLowerer = (script, file) => {
        const result = transformSync(script, {
            cwd: '/',
            filename: file,
            sourceType: 'script',
            configFile: false,
            babelrc: false,
            // no browser targets are read: a lowering transform needs none, and the search is a file read per call
            browserslistConfigFile: false,
            compact: false,
            retainLines: true,
            comments: true,
            plugins: [asyncToGenerator, asyncGenerators],
            parserOpts: { allowReturnOutsideFunction: true }
        });
        if (result === null || typeof result.code !== 'string') throw new Error('Babel produced no code for ' + file);
        return result.code;
    };
    lowerer.id = 'babel-' + version + '-async-to-generator';
    return lowerer;
}
