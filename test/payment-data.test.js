'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { redactSecrets } = require('../src/lib/guard');
const { execute, direct } = require('../src/lib/context-budget');

const pan = '4111'.padEnd(16, '1');

// The sequential F1 test lost its B1 path and isolated the repair because
// the runtime revision started with fifteen decimal digits.
test('only assigned dependency paths keep their numeric revision component', async t => {
  const { paymentRequest, withPaymentJob } = require('../src/lib/payment-data');
  const previous = process.env.ARW_PAYMENT_DATA;
  t.after(() => {
    if (previous === undefined) delete process.env.ARW_PAYMENT_DATA;
    else process.env.ARW_PAYMENT_DATA = previous;
  });
  process.env.ARW_PAYMENT_DATA = 'auto';
  const id = '063779099871605b';
  for (const sep of ['/', '\\']) {
    const dir = ['run', 'review', 'revisions', id].join(sep);
    const file = [dir, 'packets', 'technical', 'B1.json'].join(sep);
    const prompt = '- dependency packet: ' + file;
    const assigned = { dir, paths: [file] };
    const probe = (value, binding) => withPaymentJob([], async () => {
      await Promise.resolve();
      const first = paymentRequest({ prompt: value });
      const repair = paymentRequest({ prompt: 'repair' });
      return [first.prompt, !!first.paymentRestricted, !!repair.paymentRestricted];
    }, binding);
    const masked = ['[REDACTED:payment]', true, true];
    const [own, foreign] = await Promise.all([probe(prompt, assigned), probe(prompt)]);
    assert.deepEqual(own, [prompt, false, false]);
    assert.deepEqual(foreign, masked);
    for (const input of [prompt.replace('B1','B2'), prompt + ' ' + pan, file, 'cardNumber: ' + id])
      assert.deepEqual(await probe(input, assigned), masked);
    const unsafe = file.replace('run', pan);
    assert.deepEqual(await probe('- dependency packet: ' + unsafe,
      { dir: dir.replace('run', pan), paths: [unsafe] }), masked);
    assert.deepEqual(await probe(prompt + '\ncardNumber: ' + pan, assigned),
      [prompt + '\n[REDACTED:payment]', true, true]);
    process.env.ARW_PAYMENT_DATA = 'restricted';
    assert.deepEqual((await probe(prompt, assigned)).slice(1), [true, true]);
    process.env.ARW_PAYMENT_DATA = 'auto';
  }
});

// Q455: a rejected quote in a repair serialized several source lines together.
test('a motion comment inside a multiline repair quote preserves the source and adjacent controls', () => {
  const { redactPayment } = require('../src/lib/payment-data');
  const comment = '// canvas pan: "west"';
  const packet = tail => JSON.stringify({ quote: 'center() {\n' + comment + '\n' + tail });
  const clean = packet('return 1;\n}');
  assert.equal(redactPayment(clean).text, clean);
  for (const tail of ['cvv: "SYNTHETIC"', '+ "SYNTHETIC"', 'pan: "SYNTHETIC"']) {
    assert.ok(!redactPayment(packet(tail)).text.includes('SYNTHETIC'));
  }
  assert.ok(redactPayment(String.raw`// canvas pan: \"west\"\nreturn 1;`).redactions.length);
});

// Q447 staged and worktree reviews were complete despite three hidden rows.
test('payment gaps prevent an unqualified outcome on both Git sides', () => {
  const {computeOutcome}=require('../src/lib/outcome');
  const evaluate=lines=>computeOutcome({
    packets:[],jobs:[],clusters:[],rebuttals:[],items:[],
    patch:['diff --git a/shop.js b/shop.js','--- a/shop.js','+++ b/shop.js',
      '@@ -1 +1,5 @@',...lines].join('\n'),
  });
  const after=['-old','+before','+// cardNumber='+pan,'+// cvv=369',
    '+// cardholder_name="FAKE SOURCE HOLDER"','+after'];
  for(const lines of [after,['-// cvv=369','+new'],[' // cvv=369','+new']]){
    const result=evaluate(lines);
    assert.equal(result.complete,false);
    assert.equal(result.recommendation,'needs_investigation');
    assert.equal(result.gaps.length,1);
    assert.match(result.gaps[0],/Payment masking.*file 1.*hunk 1/);
    assert.doesNotMatch(result.gaps[0],/369|FAKE|4111/);
  }
  assert.equal(evaluate(['-old','+before','+// ordinary','+after']).complete,true);
});
test('broken JSON and duplicate keys cannot hide escaped payment rows in repairs', () => {
  const {paymentRequest}=require('../src/lib/payment-data');
  for (const value of ['cardholder_name,cvv\nSYNTHETIC_ONLY,000',
    'COPY cards (cardholder_name) FROM stdin;\r\nSYNTHETIC_ONLY\r\n\\.']) {
    const raw = JSON.stringify({note:value});
    for (const previous of [raw.slice(0,-1),raw.slice(0,raw.indexOf('SYNTHETIC_ONLY')+14),
      'output: '+raw,raw.slice(0,-1)+',"note":"ok"}']) {
      for (const prompt of [previous,JSON.stringify({previous})]) {
        assert.equal(paymentRequest({prompt}).prompt,'[REDACTED:payment]');
      }
    }
  }
  const prompt = '{"note":"product,quantity\\nshirt,2';
  assert.equal(paymentRequest({prompt}).prompt,prompt);
});

test('serialized repair text retains multiline payment boundaries', () => {
  const {paymentRequest}=require('../src/lib/payment-data');
  for (const value of ['cardholder_name,cvv\nSYNTHETIC_ONLY,000',
    'COPY cards (cardholder_name) FROM stdin;\r\nSYNTHETIC_ONLY\r\n\\.']) {
    for (const previous of [value,JSON.stringify({note:value})]) {
      const prompt = ['before',JSON.stringify({errors:[],previous}),'after'].join('\n');
      const sent = paymentRequest({prompt});
      assert.equal(sent.prompt,'before\n[REDACTED:payment]\nafter');
      assert.equal(sent.promptOnly,true);
    }
  }
});

test('null comparisons survive serialization while holder assignments stay masked', () => {
  const {redactPayment}=require('../src/lib/payment-data');
  const prompt=JSON.stringify({previous:'if (cardHolderName == null) return;\nordinary();'});
  assert.equal(redactPayment(prompt).text,prompt);
  assert.equal(redactPayment('cardholder_name = SYNTHETIC_ONLY').text,'[REDACTED:payment]');
  for (const op of ['==','===','!=','!==']) {
    const check='if (cardHolderName '+op+' "SYNTHETIC_ONLY") return;';
    for (const value of [check,JSON.stringify({previous:check})])
      assert.equal(redactPayment(value).text,'[REDACTED:payment]');
  }
});
test('COPY protects indented and psql input until an exact terminator', () => {
  const {redactPayment} = require('../src/lib/payment-data');
  for (const header of ['  COPY cards (cvv) FROM stdin;', '\\copy cards (cvv) from stdin', 'COPY cards (cvv) FROM stdin;']) {
    const raw = [header,'1|\\.','FAKE_ONLY','\\.','SELECT 1;'].join('\n');
    const text = redactPayment(raw).text;
    assert.ok(!text.includes('FAKE_ONLY'));
    assert.ok(text.endsWith('SELECT 1;'));
  }
});
test('a masked job keeps repair and fresh retries isolated from the checkout', async () => {
  const {runLooseJob} = require('../src/lib/loose-job');
  const {tmpDir} = require('./helpers');
  const saved = process.env.ARW_PAYMENT_DATA;
  process.env.ARW_PAYMENT_DATA = 'auto';
  async function probe(sensitive) {
    const seen = [];
    const result = await runLooseJob({
      workDir:tmpDir(), cwd:tmpDir(), label:'probe', model:'fake',
      buildPrompt:() => sensitive && !seen.length ? 'cvv=000' : 'Return valid JSON',
      validate:() => seen.length === 1 ? ['retry'] : [],
      executor:async a => {
        assert.ok(!a.prompt.includes('000'));
        seen.push(Boolean(a.promptOnly && a.ephemeral && a.mcpServer === null));
        return {ok:seen.length !== 2,output:'{}'};
      }
    });
    assert.equal(result.ok,true);
    return seen;
  }
  try {
    const clean = [false,false,false];
    assert.deepEqual(await Promise.all([probe(true),probe(false)]),[[true,true,true],clean]);
    assert.deepEqual(await probe(false),clean);
  } finally {
    if (saved == null) delete process.env.ARW_PAYMENT_DATA;
    else process.env.ARW_PAYMENT_DATA = saved;
  }
});
test('payment values are detected across display separators, literal encodings and form labels', () => {
  const {paymentRequest} = require('../src/lib/payment-data');
  const groups = '0'.repeat(16).match(/..../g);
  const values = [
    ...['\u2011','\u2013','\u200b','\u00ad','&nbsp;'].map(s => groups.join(s)),
    ...['\u0660','\u06f0','&#48;','&#x30;','\\x30'].map(s => s.repeat(16)),
    'let id = "'+groups.join('" + "')+'";', '"cvv": ["000"]',
    '<label>CVV</label><span>000</span>', 'cc-csc="000"'
  ];
  for (const value of values) {
    const prompt = 'unchanged\r\n+ '+value+'\r\nreturn result;';
    const sent = paymentRequest({prompt,mcpServer:{name:'mock'}});
    assert.ok(sent.prompt === 'unchanged\r\n[REDACTED:payment]\r\nreturn result;');
    assert.ok(sent.promptOnly && sent.ephemeral && !sent.mcpServer);
    assert.equal(paymentRequest(sent).prompt,sent.prompt);
  }
  for (const prompt of ['label: CVV','const n = 1000 + 2000 + 3000 + 4000;', 'const cvv = payment.cvv;']) {
    assert.equal(paymentRequest({prompt}).prompt,prompt);
  }
});

test('only exact ARW evidence IDs in this job survive embedded-number detection', async () => {
  const payment = require('../src/lib/payment-data');
  const id='EG-12d3ef'+'0'.repeat(15)+'ef1';
  const other=id.slice(0,-1)+'2';
  const sentence='Evidence links v1: '+JSON.stringify({id});
  const send=prompt=>payment.paymentRequest({prompt}).prompt;
  const masked='[REDACTED:payment]';
  assert.equal(send(sentence),masked);
  await Promise.all([id,other].map((selected,i)=>payment.withPaymentJob([{id:selected}],async()=>{
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(send(sentence),i===0?sentence:masked);
    assert.equal(send(selected+' '+pan),masked);
    assert.equal(send(selected+' cvv=000'),masked);
    assert.equal(send(selected+' '+other+' '+id),masked);
    assert.equal(send(selected+'a'),masked);
    assert.equal(send('cardNumber="'+selected+'"'),masked);
    assert.equal(send('EG-'+'0'.repeat(16)),masked);
  })));
  assert.equal(send(sentence),masked);
});

test('payment fields retain their scope across physical lines and stop at the next clean line', () => {
  const {redactPayment} = require('../src/lib/payment-data');
  for (const lines of [
    ['"cvv": [','  "071",','  "082"',']'],
    ['"cvv": ["071",', ' "082"]'],
    ['"cvc":','[','  "071", "082"',']'],
    ['cardholder_name: |-','  SYNTHETICONE','  SYNTHETICTWO'],
    ['cvv:','  - 071','  - 082'],
    ['cvv:','- 071','- 082'],
    ['"cvv": ["text]071",','  "082"]'],
    ['<cardholderName>',' SYNTHETICONE',' SYNTHETICTWO','</cardholderName>'],
    ['id,cardholder_name,cvv','a,"SYNTHETICONE','SYNTHETICTWO','SYNTHETICTHREE",071'],
    ['String cardholderName = "SYNTHETICONE" +',' "SYNTHETICTWO";'],
    ['String cardNumber = "00000000"','  + "00000000";']
  ]) {
    for (const prefix of [() => '', () => '+', i => (i+1)+'| ']) {
      const raw=[...lines,'done = true'].map((s,i)=>prefix(i)+s).join('\r\n');
      const safe=redactPayment(raw).text;
      assert.ok(!/071|082|SYNTHETIC|00000000/.test(safe));
      assert.equal(safe.split('\r\n').length,lines.length+1);
      assert.ok(safe.endsWith(prefix(lines.length)+'done = true'));
      assert.equal(redactPayment(safe).text,safe);
    }
  }
});

const fields = [
  ['card_cvv=000', '000'],
  ['X'+pan+'X', pan],
  [pan.match(/..../g).join('.'), '4111'],
  ['０'.repeat(16), '０'],
  ['\\u0030'.repeat(16), '0030'],
  ['plain ' + pan, pan],
  ['debit ' + pan.match(/..../g).join(' '), '4111'],
  ['number ' + pan.match(/..../g).join('-'), '4111'],
  ['{"cardNumber":"1234567890123456"}', '1234567890123456'],
  ['{"cardholderName":"SYNTHETIC USER"}', 'SYNTHETIC USER'],
  ['expiry_date=12/29', '12/29'],
  ['"cvv2": "369"', '369'],
  ['CVC: 4321', '4321'],
  ['pin=9876', '9876'],
  ['pin_block: "AA112233445566BB"', 'AA112233445566BB'],
  ['%B' + pan + '^SAMPLE/NAME^291210112345?', 'SAMPLE/NAME'],
  [';' + pan + '=291210112345?', '291210112345'],
  ['track2Data="99001122D291210112345"', 'D291210112345'],
  ['serviceCode: 998', '998'],
  [JSON.stringify('{"cvv":"369"}'), '369'],
  ['cardholder_name = "SYNTHETIC USER"', 'SYNTHETIC USER'],
  ['exp_month: "12"', '"12"'],
  ['security_code=789', '789'],
  ['card_number=4111-1111-1111-1111, cvv=123', '123'],
  ['pan: ' + pan + ' cvv: 123', '123'],
  ['"cvv":\n  "369"', '369'],
  ['"id","cvv","limit"\n1,369,15', '369'],
  ['cardNumber,cvv,cardholderName\n'+pan+',369,SYNTHETIC USER\n'+pan+',478,OTHER', '478'],
  ['card[cvc]=369', '369'],
  ['<input name="cvv" value="369">', '369'],
  ['<cardholderName>SYNTHETIC USER</cardholderName>', 'SYNTHETIC USER'],
  ['card ' + pan + ' expiry 12/29', '12/29'],
  ['payment.holderName=SYNTHETIC USER', 'SYNTHETIC USER'],
  [pan.match(/..../g).join('\u202f'), '4111'],
  [pan.match(/..../g).join('  '), '4111'],
  ['"card":{"number":"'+pan+'","name":"SYNTHETIC USER"}', 'SYNTHETIC USER'],
];
test('payment fields are fully hidden, line stable, count-only and idempotent', () => {
  for (const [i, [line, secret]] of fields.entries()) {
    const result = redactSecrets('start\n' + line + '\nend');
    assert.ok(!JSON.stringify(result).includes(secret), 'case ' + i);
    assert.ok(result.redactions.length);
    assert.equal(result.text.split('\n').length, line.split('\n').length + 2);
    assert.equal(redactSecrets(result.text).text, result.text, 'repeat case ' + i);
  }
});
test('presentation and empty diff rows cannot separate sensitive values from their label', () => {
  const samples = [
    ['"card": {','  "name":"DEMO HOLDER",','  "cvv":745','}'],
    ['cardholder_name: |','  DEMO HOLDER'],
    ['req.setCvv("745");'],
    ['card%5Bcvc%5D=745'],
    ['"cvv":', '', ' "745"'],
    ['INSERT INTO t (id, cvv)', 'VALUES (1, 745);'],
    ['String pan = "45678123" +',' "12873456";'],
    ['45678123','12873456'],
  ];
  for (const lines of samples) for (const prefix of ['', '+', '12| ']) {
    const input = lines.map(s=>prefix+s).join('\r\n');
    const {text} = redactSecrets(input);
    assert.doesNotMatch(text, /DEMO HOLDER|745|45678123|12873456/);
    assert.equal(text.split('\r\n').length, lines.length);
    assert.equal(redactSecrets(text).text,text);
  }
});

test('SQL columns and literal argument bindings retain payment context', () => {
  for (const prefix of ['card.', 'card', 'card_', 'card-', 'payment.']) {
    for (const field of ['ExpiryYear','ExpiryMonth','ExpirationYear','ExpirationMonth']) {
      const row = prefix+field+'=2097';
      assert.doesNotMatch(redactSecrets(row).text,/2097/,row);
    }
  }
  for (const input of [
    'payload.put("cvv", "738");',
    'const payment = { cvv: \x60738\x60 };',
    'card.verificationCode=738',
    'INSERT INTO customer_cards\n(id, cardholder_name, cvv)\nVALUES (15, \'EXAMPLE USER\', \'738\');',
  ]) assert.doesNotMatch(redactSecrets(input).text, /738|EXAMPLE USER/);
  for (const text of [
    'item = 12345678\ncount = 87654321',
    '2026-12-24\n2026-12-25',
    Array.from({length:11}, (_,i) => 'line-' + (95+i) + ' value=' + (95+i)*3).join('\n'),
    'INSERT INTO flags (id, name)\nVALUES (1, \'alpha\');',
  ]) assert.equal(redactSecrets(text).text,text);
});

test('track data starts at a boundary, not within the C3 context digest', () => {
  const digest = '32c62bc042190890402d25928af934c7e86b5db1a91396f7de99ab36f1e49458';
  const context = JSON.stringify({context_digest:digest});
  assert.equal(redactSecrets(context).text,context);
  for (const value of ['%B'+pan+'^USER/SAMPLE^2912101?', ';'+pan+'=2912101?', pan+'D2912101', pan+'=2912101']) {
    const result = redactSecrets(context+' '+value);
    assert.ok(result.redactions.some(r=>r.kind==='payment-track'));
    assert.ok(!result.text.includes('2912101'));
  }
});

// Q436 and Q450 lost source coverage for a movement direction.
test('spatial pan directions retain exact source without exempting adjacent payment fields', () => {
  const {redactPayment}=require('../src/lib/payment-data');
  for(const code of ['    // camera pan: "left"', '    // viewport pan: "north"', "camera.pan('right');"]){
    for (const text of [code, '+17| '+code, JSON.stringify({lines:[code]})]) {
      assert.equal(redactPayment(text).text,text);
      assert.equal(redactSecrets(text).text,text);
    }
    for(const text of [code+' cvv=369', 'cvv=369 '+code, JSON.stringify([code,'cvv=369'])])
      assert.ok(!redactPayment(text).text.includes('369'));
    assert.ok(!redactPayment(code+'\n// cardNumber='+pan).text.includes(pan));
  }
  for(const text of ['pan: "north"', 'camera pan: "unknown"', 'viewport pan: "'+pan+'"',
    'camera.pan("'+pan+'");', 'camera pan: "left'+pan+'"', 'camera pan: "left" + "369"'])
    assert.equal(redactPayment(text).text,'[REDACTED:payment]');
});

test('payment masking keeps a continuation operator at the start of a source line', () => {
  const {redactPayment}=require('../src/lib/payment-data');
  const text='pan: "SYNTHETIC_ONLY"\n+ "369"\n+ "EXTRA_ONLY"\nkeep();';
  const result=redactPayment(text);
  assert.deepEqual(result.text.split('\n'),[
    '[REDACTED:payment]', '[REDACTED:payment]', '[REDACTED:payment]', 'keep();'
  ]);
  assert.equal(redactPayment('let label = "x"\n+ "y"').redactions.length,0);
});

test('ordinary source and hashes stay useful', () => {
  const text = ['String cardNumber = request.getCardNumber();', 'class CardHolder {}',
    'if (cvv.length() != 3) return false;', 'const pin = request.pin;', 'min: 1234',
    'sha=' + 'a1234567890123456b'.repeat(3), '2026-12-23T18:03:47Z'].join('\n');
  assert.equal(redactSecrets(text).text, text);
  const prose = 'For a FLOW pin supply its anchor object alone, never both.\nOne note per row, before evidence.';
  assert.equal(redactSecrets(prose).text, prose);
  for (const heading of ['id,cvv', 'id;"cvv"', '+id|PIN', 'id\tcardholder_name']) {
    const sep = heading.match(/[,;|\t]/)[0];
    assert.ok(!redactSecrets(heading + '\n1' + sep + '372').text.includes('372'));
  }
});
test('the initial and repair prompts reach a local executor filtered', async () => {
  let calls = 0;
  const fake = async args => {
    calls++;
    assert.ok(!args.prompt.includes(pan));
    assert.ok(!args.prompt.includes('369'));
    return { ok:true };
  };
  for (const send of [execute, direct]) {
    await send(fake, {prompt:'diff ' + pan, label:'first'});
    await send(fake, {prompt:'repair "cvv2": "369"', label:'repair'});
  }
  assert.equal(calls, 4);
});

test('payment jobs restrict the transport even after an earlier masking pass', async () => {
  const old = process.env.ARW_PAYMENT_DATA;
  try {
    const fake = async a => {
      assert.equal(a.promptOnly, true);
      assert.equal(a.ephemeral, true);
      assert.ok(!a.mcpServer && !a.resumeThreadId);
      return {ok:true};
    };
    await execute(fake,{prompt:redactSecrets(pan).text, mcpServer:{name:'unsafe'}});
    process.env.ARW_PAYMENT_DATA = 'restricted';
    await execute(fake,{prompt:'ordinary source'});
    for (const extra of [{images:['x.png']},{resumeThreadId:'previous'},{outputSchema:{description:pan}}]) {
      await assert.rejects(execute(fake,{prompt:'ordinary source', ...extra}), /payment/i);
    }
    await assert.rejects(require('../src/lib/copilot').runCopilot({prompt:pan}), /payment/i);
  } finally {
    if (old == null) delete process.env.ARW_PAYMENT_DATA;
    else process.env.ARW_PAYMENT_DATA = old;
  }
});
