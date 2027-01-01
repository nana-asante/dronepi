"""Offline masks with known synthetic depth, no camera or actuator access."""
import unittest
import numpy as np
from outdoor import objects

class OutdoorTests(unittest.TestCase):
    def test_two_surfaces(self):
        logits=np.zeros((150,80,80),'f')
        logits[2]=4
        logits[4,10:48,6:25]=12
        logits[1,10:60,37:65]=12
        logits[25,30:60,37:65]=14
        d=np.full((80,80),18,'f')
        d[:,:30]=6
        self.assertEqual([(b["label"],b["meters"]) for b in objects(logits,d)],
                         [("tree",6),("building",18)])
        d[10:30]=70
        self.assertTrue(all(b["meters"] is None for b in objects(logits,d)))
        self.assertFalse(objects(logits*0,d))
