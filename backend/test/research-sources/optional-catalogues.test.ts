import test from "node:test";
import assert from "node:assert/strict";
import {searchJacarCatalog} from "../../src/research-sources/jacar-catalog.js";
import {searchNaoj,naojPageList} from "../../src/research-sources/naoj-rare-books.js";
import books from "../../src/research-sources/data/jacar-mofa.json" with {type:"json"};
import exhibit from "../../src/research-sources/data/jacar-excerpts.json" with {type:"json"};
import naoj from "../../src/research-sources/data/naoj-rare-books-20261206.json" with {type:"json"};

test("JACAR distinguishes missing data from an empty result",async()=>{
  for(const [query,installed] of [["holding:mofa missing-query",books.rows.length],["missing-query",books.rows.length&&exhibit.rows.length]] as const){
    const result=searchJacarCatalog(query,1,"test");
    if(installed)assert.equal((await result).total,0);
    else await assert.rejects(result,{code:"unavailable"});
  }
});
test("NAOJ requires local holdings before page lookup",async()=>{
  if(naoj.rows.length)assert.equal((await searchNaoj("missing-query",1,"test")).total,0);
  else {
    await assert.rejects(searchNaoj("missing-query",1,"test"),{code:"unavailable"});
    assert.throws(()=>naojPageList.path("page:100258585/1"),{code:"unavailable"});
  }
});

import { searchBerlinSinica } from "../../src/research-sources/berlin-sinica.js";
import berlinData from "../../src/research-sources/data/berlin-sinica-20261205.json" with {type:"json"};
test("berlin distinguishes missing data from an empty result", async () => {
  const result = searchBerlinSinica("missing-query-960c6e", 1, "test");
  if (berlinData.rows.length) assert.equal((await result).total, 0);
  else await assert.rejects(result, {code:"unavailable"});
});

import { searchBnfPelliot } from "../../src/research-sources/bnf-pelliot.js";
import bnfData from "../../src/research-sources/data/bnf-pelliot-20260801.json" with {type:"json"};
test("bnf distinguishes missing data from an empty result", async () => {
  const result = searchBnfPelliot("missing-query-960c6e", 1, "test");
  if (bnfData.rows.length) assert.equal((await result).total, 0);
  else await assert.rejects(result, {code:"unavailable"});
});

import { searchDilaPlaces } from "../../src/research-sources/dila-authorities.js";
import dilaData from "../../src/research-sources/data/dila-open-places-20261201.json" with {type:"json"};
test("dila distinguishes missing data from an empty result", async () => {
  const result = searchDilaPlaces("place:missing-query-960c6e", 1, "test");
  if (dilaData.rows.length) assert.equal((await result).total, 0);
  else await assert.rejects(result, {code:"unavailable"});
});

import { searchFrus } from "../../src/research-sources/frus.js";
import frusData from "../../src/research-sources/data/frus-toc-e971439b.json" with {type:"json"};
test("frus distinguishes missing data from an empty result", async () => {
  const result = searchFrus("missing-query-960c6e", 1, "test");
  if (frusData.rows.length) assert.equal((await result).total, 0);
  else await assert.rejects(result, {code:"unavailable"});
});

import { searchKanripo } from "../../src/research-sources/kanripo.js";
import kanripoData from "../../src/research-sources/data/kanripo-78171192.json" with {type:"json"};
test("kanripo distinguishes missing data from an empty result", async () => {
  const result = searchKanripo("missing-query-960c6e", 1, "test");
  if (kanripoData.rows.length) assert.equal((await result).total, 0);
  else await assert.rejects(result, {code:"unavailable"});
});

import { searchTohoBooks } from "../../src/research-sources/kyoto-toho.js";
import kyotoData from "../../src/research-sources/data/kyoto-toho-20261205.json" with {type:"json"};
test("kyoto distinguishes missing data from an empty result", async () => {
  const result = searchTohoBooks("missing-query-960c6e", 1, "test");
  if (kyotoData.rows.length) assert.equal((await result).total, 0);
  else await assert.rejects(result, {code:"unavailable"});
});

import { searchNclRubbings } from "../../src/research-sources/ncl-rubbings.js";
import nclData from "../../src/research-sources/data/ncl-rubbings-20250318.json" with {type:"json"};
test("ncl distinguishes missing data from an empty result", async () => {
  const result = searchNclRubbings("missing-query-960c6e", 1, "test");
  if (nclData.rows.length) assert.equal((await result).total, 0);
  else await assert.rejects(result, {code:"unavailable"});
});
