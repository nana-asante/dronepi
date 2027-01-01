import unittest
from pathlib import Path
from configure import configure

host = "test-drone.duckdns.org"
conf = (Path(__file__).resolve().parents[1]/'nginx.conf').read_text().replace('server_name 10.42.0.1;',f'server_name {host};')
dns = 'address=/other/10.42.0.1\n'

class Portal(unittest.TestCase):
    def test_upgrade(self):
        new,options,name = configure(conf,dns)
        self.assertEqual(name,host)
        self.assertIn('application/captive+json',new)
        self.assertIn(f'https://{host}/farm-welcome',new)
        self.assertIn('address=/captive.apple.com/10.42.0.1',options)
        self.assertIn(f'dhcp-option-force=114,https://{host}/farm-capport',options)
        self.assertEqual(new.split('listen 10.42.0.1:80')[1],conf.split('listen 10.42.0.1:80')[1])
        self.assertIn('location /api/ { return 403; }',new)
        self.assertEqual(configure(new,options),(new,options,name))
    def test_conflict(self):
        with self.assertRaises(ValueError):
            configure(conf,'dhcp-option=114,https://other/')
    def test_unknown(self):
        with self.assertRaises(ValueError):
            configure('server_name _;',dns)

from unittest.mock import patch
import watch

class Watcher(unittest.TestCase):
    @patch('watch.log')
    @patch('watch.time.sleep')
    @patch('watch.connected',return_value=True)
    @patch('watch.sp.check_output')
    def test_verified(self,run,*_):
        run.side_effect=['interface: en0',f'option 114 https://{host}/farm-capport',
            ('{"captive":true,"user-portal-url":"https://'+host+'/farm-welcome"}').encode(),b'Welcome to FarmDrone']
        self.assertTrue(watch.verify_portal(host))
    def test_wrong_host(self):
        self.assertFalse(watch.verified("unexpected.example"))
    @patch('watch.time.sleep')
    @patch('watch.time.monotonic',side_effect=[0,1,200])
    @patch('watch.connected',return_value=True)
    @patch('watch.sp.check_output')
    def test_no_lease(self,run,*_):
        run.side_effect=['interface: en0','',b'{"captive":false}']
        self.assertFalse(watch.verify_portal(host))
