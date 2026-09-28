import { render, screen } from '@testing-library/react';
import { Button } from '@mui/material';
test('ui smoke', () => { render(<Button>hi</Button>); expect(screen.getByText('hi')).toBeInTheDocument(); });
