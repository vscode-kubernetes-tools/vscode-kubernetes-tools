import * as assert from 'assert';
import { parseLineOutput } from '../../src/outputUtils';

suite('Output utilities', () => {
    test('parses full kubectl wide output when a namespace is wider than its header column', () => {
        const rows = parseLineOutput([
            'NAMESPACE   NAME                                                              READY   STATUS      RESTARTS   AGE     IP             NODE          NOMINATED NODE   READINESS GATES',
            'superset-operator-system   superset-operator-686c6cdb96-k4qlw                                1/1     Running     0                 6d4h    10.20.30.40    worker-01     <none>           <none>',
        ], /\s\s+/g);

        assert.deepStrictEqual(rows, [{
            namespace: 'superset-operator-system',
            name: 'superset-operator-686c6cdb96-k4qlw',
            ready: '1/1',
            status: 'Running',
            restarts: '0',
            age: '6d4h',
            ip: '10.20.30.40',
            node: 'worker-01',
            'nominated node': '<none>',
            'readiness gates': '<none>',
        }]);
    });

    test('keeps the canonical first name when a table repeats a header', () => {
        const rows = parseLineOutput([
            'NAME         AGE   NAME',
            'canonical    1d    display-name',
        ], /\s\s+/g);

        assert.deepStrictEqual(rows, [{ name: 'canonical', age: '1d' }]);
    });

    test('keeps empty columns using the positional fallback', () => {
        const rows = parseLineOutput([
            'NAME    IP        NODE',
            'pod-a             worker-01',
        ], /\s\s+/g);

        assert.deepStrictEqual(rows, [{ name: 'pod-a', ip: '', node: 'worker-01' }]);
    });
});
