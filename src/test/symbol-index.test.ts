import test from 'node:test';
import assert from 'node:assert/strict';
import { indexLuaSymbols } from '../symbol-index.js';

test('symbol ranges retain nested closures and ignore fake functions in comments and strings', () => {
  const source = '-- function V:fake() end\nlocal V = class("V", Base, function() return Node:create() end)\nfunction V:ctor()\n self:helper(function() print("function V:fake() end") end)\nend\nfunction V:helper(cb) cb() end';
  const index = indexLuaSymbols(source);
  assert.deepEqual(index.map(item => item.names), [['V'], ['V.ctor'], ['V.helper']]);
  assert.match(source.slice(index[1]!.start, index[1]!.end), /self:helper/);
  assert.ok(index[0]!.references.includes('Node.create'));
  assert.ok(index[1]!.references.includes('self.helper'));
  assert.equal(index[1]!.startLine, 3);
  assert.equal(index[1]!.endLine, 5);
});

test('symbol index flags dynamic access and preserves CRLF offsets and dialect parsing', () => {
  const source = 'local V = {}\r\nfunction V:read(key) return self[key] end\r\n';
  const method = indexLuaSymbols(source)[1]!;
  assert.equal(source.slice(method.start, method.end), 'function V:read(key) return self[key] end');
  assert.equal(method.dynamicAccess, true);
  assert.equal(indexLuaSymbols('function V:read() return self["helper"]() end')[0]!.dynamicAccess, true);
  assert.throws(() => indexLuaSymbols('function incomplete('));
});
